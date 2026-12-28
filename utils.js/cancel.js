import { readPool, writePool } from "../config/db-pool.js";
import { insertQuery, hasColumn } from "./query-util.js";
import { restoreStock, restoreStockPartial } from "./product-options.js";
import logger from "./winston/index.js";
import { logTrx, statusText } from "./trx-log.js";
import { hideReviewsForCanceled } from "./review-policy.js";

// 취소 부수처리 — 재고 복구 · 적립 포인트 회수 · 사용 포인트 환불.
//
// 왜 한 곳으로 모았나:
//   같은 '취소'인데 PG 경로마다 하는 일이 달랐다. 코드를 따라가 보니 이랬다.
//
//     경로              취소표시  재고  적립회수  사용환불
//     헥토·페이베리        O       O      O        O
//     포스페이             O       O      ✕        ✕
//     페이레터             O       O      ✕        ✕
//     핀트리               O       O      ✕        ✕
//     위루트               O       ✕      ✕        ✕
//     페이베리 기본경로    ✕       ✕      ✕        ✕     ← DB 를 아예 안 건드렸다
//     포스페이 웹훅        O       ✕      ✕        ✕
//
//   경로가 늘 때마다 빠뜨릴 자리가 늘어난다. 이제 전부 이 함수 하나를 부른다.
//
// ── 멱등성 ──────────────────────────────────────────────────────────────────
// 별도 표시 컬럼을 두지 않는다. **원장에서 역산**한다:
//   회수해야 할 적립 = Σ(type 0)          이미 회수한 것 = |Σ(음수 type 5)|
//   돌려줄 사용분   = transactions.use_point  이미 돌려준 것 = Σ(양수 type 5)
// 남은 것이 0 이면 아무것도 넣지 않는다. 그래서 콜백이 두 번 와도, 관리자가 두 번 눌러도
// 포인트가 두 번 움직이지 않는다. (재고는 product_stock_moves 의 UNIQUE 가 같은 일을 한다)
//
// ── 비율 ────────────────────────────────────────────────────────────────────
// ratio 는 부분취소용이다(0~1). **누적** 비율이다 — 이번 취소까지 합쳐 원래 상품가의 몇 할이 취소됐나.
// 그래서 '이번에 움직일 몫' = floor(총액 × 누적비율) − 이미 움직인 것.
// ⚠ 예전엔 floor(총액 × 누적비율) 을 통째로 '이번 몫'으로 넣어, 1/3 씩 세 번 취소하면
//   두 번째에 2/3 를 또 돌려줘 사용 포인트·적립 회수가 원금보다 많이 움직였다(2026-10-19 오픈 전 점검).
// ⚠ 비율로 계산할 때는 **버림**하고, 마지막(전체) 취소에서 남은 잔액을 전부 정산한다.
//   반올림으로 나눠 붙이면 조각들의 합이 원금과 1원씩 어긋난다.
//   네이버·카페24도 부분취소 시 사용 포인트·쿠폰을 취소 금액에 비례해 환원하는 방식이다.

const 원장합 = async (trans_id, where) => {
    const [rows] = await readPool.query(
        `SELECT COALESCE(SUM(point), 0) AS p FROM points WHERE trans_id=? AND ${where}`, [trans_id]);
    return Number(rows[0]?.p) || 0;
};

// 이번 취소로 돌려줄 '사용 포인트' 몫. applyCancelEffects ② 와 같은 식이다.
// 부분취소는 PG 에 이 몫을 뺀 금액만 환불해야 한다 — 포인트로 낸 부분은 포인트로 돌려주므로.
export const 사용포인트몫 = async (trans_id, use_point, ratio = 1) => {
    const 전체 = !(ratio > 0 && ratio < 1);
    const 사용총액 = Math.abs(Number(use_point) || 0);
    if (!사용총액) return 0;
    const 이미환불 = await 원장합(trans_id, 'type=5 AND point>0');
    const 남은환불 = Math.max(0, 사용총액 - 이미환불);
    return 전체 ? 남은환불 : Math.max(0, Math.min(남은환불, Math.floor(사용총액 * ratio) - 이미환불));
};

// 같은 주문의 취소를 한 번에 하나만 돌린다(MySQL GET_LOCK — 서버 프로세스가 여럿이어도 걸린다).
// 관리자가 두 탭에서, 또는 서로 다른 idem_key 로 동시에 누르면 둘 다 '남은 수량'을 통과해
// PG 환불이 두 번 나갈 수 있었다. 잠금을 못 잡으면 null 을 돌려준다(기다리지 않는다).
export const withCancelLock = (trans_id, fn) => 이름잠금(`shopgo:cancel:${Number(trans_id) || 0}`, fn);
// 주문이 아닌 것(관리자 결제 링크)도 같은 방식으로 잠근다.
export const 이름잠금 = async (이름, fn) => {
    const conn = await writePool.getConnection();
    let 잡음 = false;
    try {
        const [[r]] = await conn.query(`SELECT GET_LOCK(?, 0) AS ok`, [이름]);
        잡음 = Number(r?.ok) === 1;
        if (!잡음) return null;
        return await fn();
    } finally {
        if (잡음) { try { await conn.query(`SELECT RELEASE_LOCK(?)`, [이름]); } catch (e) { /* 연결이 끊기면 MySQL 이 풀어 준다 */ } }
        conn.release();
    }
};

// 취소 부수처리를 한다. 실패해도 던지지 않는다 —
// 취소는 이미 PG 에서 끝난 뒤라, 여기서 던지면 '돈은 돌려줬는데 화면은 실패'가 된다.
export const applyCancelEffects = async (trans_id, { ratio = 1, restock = true } = {}) => {
    const tid = Number(trans_id) || 0;
    if (!tid) return false;
    const 전체 = !(ratio > 0 && ratio < 1);

    if (restock) {
        try {
            await restoreStock(tid);
        } catch (e) {
            logger.error(`[취소] 재고 복구 실패 trans_id=${tid}: ${e?.sqlMessage || e?.message || e}`);
        }
    }

    try {
        const [rows] = await readPool.query(
            `SELECT id, brand_id, user_id, use_point FROM transactions WHERE id=?`, [tid]);
        const trx = rows[0];
        if (!trx?.user_id) return true; // 비회원 주문은 포인트가 없다

        // ① 적립됐던 포인트 회수 (음수로 넣는다)
        const 적립총액 = await 원장합(tid, 'type=0');
        const 이미회수 = Math.abs(await 원장합(tid, 'type=5 AND point<0'));
        const 남은회수 = Math.max(0, 적립총액 - 이미회수);
        const 이번회수 = 전체 ? 남은회수 : Math.max(0, Math.min(남은회수, Math.floor(적립총액 * ratio) - 이미회수));
        if (이번회수 > 0) {
            await insertQuery('points', {
                brand_id: trx.brand_id, user_id: trx.user_id, sender_id: 0,
                point: -이번회수, type: 5, trans_id: tid,
                note: 전체 ? '주문취소 - 적립 회수' : '부분취소 - 적립 회수',
            });
        }

        // ② 주문에 썼던 포인트 환불 (양수로 넣는다)
        //    ready 에서 use_point 만큼 음수 행(type 10)을 넣으므로 취소 때 반드시 돌려줘야 한다.
        //    이걸 빠뜨리면 취소할 때마다 고객 포인트가 증발한다.
        const 사용총액 = Math.abs(Number(trx.use_point) || 0);
        const 이미환불 = await 원장합(tid, 'type=5 AND point>0');
        const 남은환불 = Math.max(0, 사용총액 - 이미환불);
        const 이번환불 = 전체 ? 남은환불 : Math.max(0, Math.min(남은환불, Math.floor(사용총액 * ratio) - 이미환불));
        if (이번환불 > 0) {
            await insertQuery('points', {
                brand_id: trx.brand_id, user_id: trx.user_id, sender_id: 0,
                point: 이번환불, type: 5, trans_id: tid,
                note: 전체 ? '주문취소 - 사용 포인트 반환' : '부분취소 - 사용 포인트 반환',
            });
        }
    } catch (e) {
        logger.error(`[취소] 포인트 처리 실패 trans_id=${tid}: ${e?.sqlMessage || e?.message || e}`);
    }
    return true;
};

// ── 부분취소 ────────────────────────────────────────────────────────────────
//
// 취소(환불) 실행이 가능한 상태: 출고 전 + 취소요청(trx_status 0·1·5·10).
// 출고 이후는 취소가 아니라 반품 절차다.
//
// ⚠ 1(취소요청)을 반드시 포함한다 — 고객이 취소요청을 내면 trx_status 가 1 로 바뀌는데,
//   관리자는 바로 그 요청 건을 이 화면에서 '실행'해야 한다. 예전엔 1 이 빠져 있어
//   요청 건을 열면 cancelable=false 로 '이미 취소/출고된 주문'이라며 0원만 떴다(실행 불가).
//   (getCancelState 만 이 상수를 쓴다 = 관리자 실행 경로. 고객의 '재요청 방지'는
//    transaction.controller 의 cancelRequest 가 자체 [5,10]+trx_status==1 검사로 따로 막는다.)
export const CANCELABLE_STATUS = [0, 1, 5, 10];
// 출고 이후(출고완료·배송중·배송완료). 관리자는 **확인을 거쳐** 취소할 수 있다(2026-09-11 가맹점 요청 → 사장님 결정).
// 손님의 취소요청은 여전히 막는다(transaction.controller cancelRequest 의 [5,10]).
// 그전엔 가맹점이 상태를 「취소요청」으로 바꾼 뒤 취소하는 우회를 썼다 — 이력도 안 남고 손님에게 취소요청으로 보였다.
export const SHIPPED_STATUS = [15, 20, 25];

// 줄 하나의 '개당 상품가'. 배송비는 뺀다 — 배송비는 개수로 나눌 성질이 아니다.
// (order_amount 는 그 줄의 배송비를 포함한 값이다. pay.controller 가 그렇게 넣는다)
const 줄단가 = (line) => {
    const 상품가 = Math.max(0, (Number(line.order_amount) || 0) - (Number(line.delivery_fee) || 0));
    const 수량 = Math.max(1, Number(line.order_count) || 1);
    return { 상품가, 수량, 단가: Math.floor(상품가 / 수량) };
};

// 추가상품 줄인가 — 주문 줄의 order_groups 스냅샷에 addon_line=1 이 실려 있다(pay.controller 가 주문 때 저장).
export const 추가상품줄인가 = (line) => {
    try {
        const g = typeof line?.order_groups === 'string' ? JSON.parse(line.order_groups || '[]') : (line?.order_groups ?? []);
        return Array.isArray(g) && g.some((x) => Number(x?.addon_line) === 1);
    } catch (e) { return false; }
};

// 본상품을 다 취소하면 그 상품의 추가상품 줄도 남은 수량 전부를 취소 목록에 넣는다(2026-11-20).
//   주문 때 규칙과 같다: 추가상품 줄은 같은 상품의 본상품 줄이 있어야 한다(pay.controller recalcOrderAmount).
//   그대로 두면 본상품은 취소되고 소스·포장 같은 추가상품만 발송된다.
//   lines: getCancelState 의 줄(remain_count 포함), 요청: [{ order_id, qty }] — 요청을 고쳐서 돌려준다.
//   본상품 줄을 못 찾는 추가상품(옛 주문)은 건드리지 않는다.
export const 추가상품함께 = (lines, 요청) => {
    const 이번 = (id) => 요청.filter((r) => Number(r.order_id) === Number(id)).reduce((s, r) => s + (Number(r.qty) || 0), 0);
    const 남음후 = (l) => (Number(l.remain_count) || 0) - Math.min(Number(l.remain_count) || 0, 이번(l.id));
    for (const a of lines ?? []) {
        if (!추가상품줄인가(a) || 남음후(a) <= 0) continue;
        const 본상품들 = lines.filter((m) => !추가상품줄인가(m) && Number(m.product_id) === Number(a.product_id));
        if (!본상품들.length || !본상품들.every((m) => 남음후(m) <= 0)) continue;
        const 기존 = 요청.find((r) => Number(r.order_id) === Number(a.id));
        if (기존) 기존.qty = Number(a.remain_count) || 0;
        else 요청.push({ order_id: Number(a.id), qty: Number(a.remain_count) || 0 });
    }
    return 요청;
};

// 제주·도서산간 추가배송비가 얹힌 줄 — 첫 본상품 줄(pay.controller 의 추가비줄 과 같은 규칙, 줄은 id 오름차순 = 담은 순서).
const 섬추가비줄id = (lines) => {
    const 줄 = (lines ?? []).find((l) => !추가상품줄인가(l)) ?? (lines ?? [])[0];
    return Number(줄?.id) || 0;
};

// 주문의 취소 가능 상태를 읽는다. 관리자 화면이 '몇 개까지 취소 가능한지' 보여줄 때 쓴다.
export const getCancelState = async (trans_id) => {
    const tid = Number(trans_id) || 0;
    if (!tid) return null;
    const [[trx]] = await readPool.query(
        // ⚠ delivery_fee 를 여기서 고르면 안 된다 — transactions 에는 그 컬럼이 없다.
        //    배송비는 주문 줄(transaction_orders.delivery_fee)에만 있고, 아래 총배송비도
        //    거기서 더한다. 이 한 칼럼 때문에 조회가 통째로 ER_BAD_FIELD_ERROR 로 죽어
        //    부분취소 창이 늘 '주문 정보를 불러오지 못했습니다' 만 띄웠다(실행 경로도 같은 함수라 함께 죽었다).
        `SELECT id, brand_id, user_id, amount, use_point, trx_method, trx_status,
                is_cancel, is_cancel_trans, ord_num
           FROM transactions WHERE id=?`, [tid]);
    if (!trx) return null;
    // 제주·도서산간 추가배송비(2026-11-12) — 칸이 있을 때만 따로 읽는다(마이그레이션 전에도 취소가 죽지 않게).
    //   부분취소의 「원래 무료배송이었나」 판정(calcDeliveryAdjust)에서 뺀다.
    if (await hasColumn('transactions', 'island_fee')) {
        const [[섬]] = await readPool.query(`SELECT island_fee FROM transactions WHERE id=?`, [tid]);
        trx.island_fee = Number(섬?.island_fee) || 0;
    }
    // 주문할 때의 배송비 규칙(2026-11-20) — 칸이 있을 때만(배송비규칙 이 쓴다)
    if (await hasColumn('transactions', 'ship_policy')) {
        const [[규칙]] = await readPool.query(`SELECT ship_policy FROM transactions WHERE id=?`, [tid]);
        trx.ship_policy = 규칙?.ship_policy ?? null;
    }
    // 결제 묶음 번호(여러 곳으로 배송, 2026-11-20) — PG 취소·포스페이 대조가 이 번호로 포스페이를 부른다(결제주문번호).
    //   빠뜨리면 두 번째 배송지부터(G-2 …) 자기 주문번호로 포스페이를 불러 「1000 Not found」로 취소가 안 된다
    //   (2026-11-21 포스몰 실주문: 첫 배송지는 ord_num = G 라 우연히 됐고, 둘째 배송지 5,000원이 막혔다).
    if (await hasColumn('transactions', 'pay_group')) {
        const [[묶음]] = await readPool.query(`SELECT pay_group FROM transactions WHERE id=?`, [tid]);
        trx.pay_group = 묶음?.pay_group || null;
    }
    // 링크결제로 결제된 주문은 포스페이 주문번호가 링크 번호(FPLINK…)다 — 빠뜨리면 우리 주문번호로 취소를 걸어 「1000 Not found」가 난다(2026-12-23).
    if (await hasColumn('transactions', 'pay_link_ord')) {
        const [[링크]] = await readPool.query(`SELECT pay_link_ord FROM transactions WHERE id=?`, [tid]);
        trx.pay_link_ord = 링크?.pay_link_ord || null;
    }
    const [rows] = await readPool.query(
        `SELECT * FROM transaction_orders WHERE trans_id=? ORDER BY id ASC`, [tid]);
    const lines = rows.map((l) => {
        const { 상품가, 수량, 단가 } = 줄단가(l);
        const 취소수량 = Number(l.cancel_count) || 0;
        return {
            ...l,
            unit_price: 단가,
            merch_amount: 상품가,
            remain_count: Math.max(0, 수량 - 취소수량),
            // 남은 상품가 — 마지막 취소는 이 값을 그대로 쓴다(나머지 정산).
            remain_amount: Math.max(0, 상품가 - (Number(l.cancel_amount) || 0)),
        };
    });
    // 고객이 '무엇을 몇 개' 취소해 달라고 했는지. 관리자 화면이 그 수량을 미리 채운다 —
    // 안 채우면 관리자가 고객 요청을 다시 읽고 손으로 옮겨 적어야 하고, 그 자리에서 어긋난다.
    let requests = [];
    try {
        const [rows] = await readPool.query(
            `SELECT order_id, SUM(req_count) AS req_count,
                    MAX(reason) AS reason, MAX(created_at) AS created_at
               FROM transaction_cancel_requests
              WHERE trans_id=? AND status=0
              GROUP BY order_id`, [tid]);
        requests = rows;
    } catch (e) {
        // 테이블이 아직 없어도(마이그레이션 전) 취소 자체는 되게 한다.
        requests = [];
    }

    return {
        trx,
        lines: lines.map((l) => ({
            ...l,
            requested_count: Number(requests.find((r) => Number(r.order_id) === Number(l.id))?.req_count) || 0,
        })),
        request_reason: requests.find((r) => r.reason)?.reason ?? null,
        has_request: requests.length > 0,
        cancelable: CANCELABLE_STATUS.includes(Number(trx.trx_status))
            && Number(trx.is_cancel) !== 1 && Number(trx.is_cancel_trans) !== 1,
        // 출고 이후 — 관리자가 회수 확인(shipped_confirm)을 붙이면 취소할 수 있다
        shipped: SHIPPED_STATUS.includes(Number(trx.trx_status)),
        cancelable_after_confirm: SHIPPED_STATUS.includes(Number(trx.trx_status))
            && Number(trx.is_cancel) !== 1 && Number(trx.is_cancel_trans) !== 1,
        all_canceled: lines.length > 0 && lines.every((l) => l.remain_count === 0),
    };
};

// 부분취소로 환불할 금액을 계산한다. **서버만 계산한다.**
//
// 화면이 보낸 금액을 믿으면 10만원 주문에 100만원 환불을 걸 수 있다.
// 화면은 수량만 보내고, 금액은 여기서 transaction_orders 를 다시 읽어 만든다.
//
// 나머지는 마지막 취소에 몰아준다 — 10,000원 3개를 1개씩 세 번 취소하면
// 3,333 + 3,333 + 3,334 여야 합계가 원금과 맞는다.
export const calcCancelAmount = (line, qty) => {
    const 수량 = Math.max(0, Number(qty) || 0);
    if (수량 <= 0 || 수량 > line.remain_count) return null;
    return 수량 === line.remain_count
        ? line.remain_amount                    // 마지막 — 남은 것 전부(나머지 정산)
        : Math.min(line.remain_amount, line.unit_price * 수량);
};

// 배송비 조정.
//
// 기성 업체(네이버·쿠팡) 규칙을 따랐다:
//   · 부분취소에는 배송비를 환불하지 않는다.
//   · 다만 부분취소로 **무료배송 조건이 깨지면** 그 배송비를 환불액에서 뺀다.
//     남은 상품이 무료배송 기준에 못 미치는데 배송비를 안 받으면 그건 공짜 배송이 된다.
//   · 전부 취소되면 배송비도 전액 환불한다.
//   · 이미상계: 앞선 부분취소에서 이미 뺀 배송비(양수). 한 주문에 배송비는 한 번만 뺀다 —
//     예전엔 기준 미달 상태에서 부분취소할 때마다 또 뺐다. 전부 취소되면 뺐던 것도 돌려준다(아무것도 안 보내므로).
//     (2026-10-19 오픈 전 점검)
// 섬추가비: 제주·도서산간 추가배송비(transactions.island_fee). 줄 배송비(총배송비)에 들어 있지만 「원래 무료배송이었나」를
//   볼 때는 빼야 한다 — 무료배송 + 제주 3,000원 주문의 총배송비는 3,000원이라, 빼지 않으면 무료배송이 아니었던 것으로 읽혀
//   부분취소로 무료 기준이 깨져도 기본 배송비를 상계하지 않는다(2026-11-12 추가배송비 도입 때 막음).
// 상품별 배송비(몰 배송비 정책을 끈 몰, 2026-11-20):
//   배송비가 상품마다 그 줄에 붙는다. 한 상품 줄을 통째로 취소하면 그 상품은 안 나가므로 그 줄 배송비를 돌려준다
//   (다취소된줄배송비 — 이번 취소로 남은 수량이 0 이 되는 줄들의 배송비, 섬추가비는 뺀 값).
//   예전엔 전체취소 때만 배송비를 돌려줘서, A·B 를 함께 사고 A 만 취소하면 A 배송비가 남았다.
//   이미돌려준배송비: 앞선 부분취소에서 돌려준 배송비(transaction_cancels.delivery_fee 양수 합) — 전체취소 때 또 돌려주지 않게 뺀다.
export const calcDeliveryAdjust = ({ 전체취소, 취소후남은상품가, 총배송비, setting, 이미상계 = 0, 섬추가비 = 0,
                                     다취소된줄배송비 = 0, 이미돌려준배송비 = 0 }) => {
    const 뺀것 = Math.max(0, Number(이미상계) || 0);
    const 돌려준것 = Math.max(0, Number(이미돌려준배송비) || 0);
    if (전체취소) return Math.max(0, 총배송비 + 뺀것 - 돌려준것);   // 양수 = 환불
    const base = parseInt(setting?.delivery_fee_default || 0) || 0;
    const freeMin = parseInt(setting?.free_ship_min || 0) || 0;
    const 정책켜짐 = base > 0 || freeMin > 0;
    if (!정책켜짐) return Math.max(0, Number(다취소된줄배송비) || 0);   // 상품별 배송비 몰
    if (freeMin <= 0) return 0;                          // 무료배송 기준이 없으면 조정 없음
    const 원래무료 = Number(총배송비) - (Number(섬추가비) || 0) <= 0;   // 무료배송으로 결제된 주문이었나(추가배송비는 빼고 본다)
    if (!원래무료) return 0;
    if (뺀것 > 0) return 0;                              // 이미 한 번 뺐다
    // 무료였는데 취소 후 기준에 미달 → 배송비를 받아야 한다(환불액에서 뺀다)
    return 취소후남은상품가 < freeMin ? -base : 0;
};

// 취소가 확정됐을 때 거래에 표시하고 부수처리까지 한 번에.
//
// is_cancel_trans 는 '이 원거래가 취소됐다'는 표시다.
// 페이베리 기본경로는 이것조차 안 세우고 있었다 — PG 에는 취소가 나갔는데
// 화면에는 정상 주문으로 남고, 매출 집계도 취소분을 그대로 안고 갔다.
// 관리자 '취소완료' 탭에 잡히게 하는 취소 원장 행.
//
// 그 탭은 is_cancel=1 인 행을 본다. 그런데 그 행을 만드는 곳이 헥토 콜백 하나뿐이었다.
// 포스페이·페이레터·위루트로 취소하면 원주문에 is_cancel_trans=1 만 찍혀서
//   · '취소요청' 탭 조건(trx_status=1 AND is_cancel=0)에 여전히 맞아 거기 그대로 남고
//   · '취소완료' 탭에는 영영 안 나타나고
//   · 주문관리에서 바로 취소한 건은 결제완료 탭에서도 빠져 **아예 사라졌다**
// 실제로 취소 처리된 6건 중 4건이 아직 취소요청 탭에 박혀 있다(2026-08-23 확인).
//
// 헥토가 만들던 것과 같은 모양으로 맞춘다 — 원거래를 복사하고 금액만 음수로.
// 그래야 이미 쌓인 81만 건과 같은 화면에서 같은 방식으로 읽힌다.
//
// cxl_dt·cxl_tm 은 '실제 취소 시각'(한국 시각)이다. 대조·웹훅은 포스페이가 알려 준 시각을 넘기고,
// 관리자가 바로 취소하면 지금 시각을 쓴다. created_at 은 우리가 반영한 시각이라 대조 주기만큼 늦을 수 있다.
// 서버 시계는 UTC 라 new Date() 의 시·분을 그대로 쓰면 9시간 어긋난다.
const 시각꼴 = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
const 한국시각 = () => new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 19).replace('T', ' ');
// 집계·검색에서 쓰는 '실제 취소 시각' 식. 시각이 없는 옛 행은 반영 시각으로 대신한다.
export const 실제취소시각식 = (table = '') => {
    const 앞 = table ? `${table}.` : '';
    return `COALESCE(TIMESTAMP(${앞}cxl_dt, ${앞}cxl_tm), ${앞}created_at)`;
};
const 취소원장행쓰기 = async (tid, cancelled_at = null) => {
    try {
        // 이미 있으면 만들지 않는다. 웹훅이 두 번 오거나 관리자가 두 번 눌러도
        // 취소가 두 건으로 보이면 안 된다. (transaction_id 에 인덱스가 있어 싸다)
        const [있나] = await readPool.query(
            `SELECT id FROM transactions WHERE is_cancel=1 AND transaction_id=? LIMIT 1`, [tid]);
        if (있나.length) return;
        const [rows] = await readPool.query(`SELECT * FROM transactions WHERE id=?`, [tid]);
        const 원거래 = rows[0];
        if (!원거래) return;
        const [취소일, 취소시] = (시각꼴.test(cancelled_at ?? '') ? cancelled_at : 한국시각()).split(' ');
        const obj = {
            ...원거래,
            ori_trx_id: 원거래.trx_id,
            cxl_dt: 취소일,
            cxl_tm: 취소시,
            is_cancel: 1,
            // 금액은 음수다. 이 부호가 '취소분'이라는 표시이자 상계 근거다.
            amount: -Math.abs(Number(원거래.amount) || 0),
            transaction_id: 원거래.id,
        };
        // 새 행이므로 원본의 키·시각은 물려받지 않는다.
        delete obj.id; delete obj.created_at; delete obj.updated_at; delete obj.is_delete;
        await insertQuery('transactions', obj);
    } catch (e) {
        // 원장 행을 못 남겨도 취소 자체는 이미 끝났다(PG 에서 돈이 나갔다).
        // 여기서 던지면 '돈은 돌려줬는데 화면은 실패'가 된다.
        logger.error(`[취소] 원장 행 기록 실패 trans_id=${tid}: ${e?.sqlMessage || e?.message || e}`);
    }
};

export const markCanceled = async (trans_id, { column = 'is_cancel_trans', actor = null, note = null, cancelled_at = null } = {}) => {
    const tid = Number(trans_id) || 0;
    if (!tid) return false;
    let 이전상태 = null;
    try {
        const [[이전]] = await readPool.query(`SELECT trx_status, brand_id, amount, ${column} AS canceled FROM transactions WHERE id=?`, [tid]);
        이전상태 = 이전 ? Number(이전.trx_status) : null;
        await writePool.query(`UPDATE transactions SET ${column}=1 WHERE id=?`, [tid]);
        // 이미 취소된 주문이면 이력을 또 쓰지 않는다 — 어드민 취소 약 1분 뒤 포스페이 통지가 돌아와 같은 취소가 두 줄이 됐다.
        // 아래 원장·재고·포인트는 그대로 돈다(멱등이라 앞에서 실패한 몫만 메운다).
        if (Number(이전?.canceled) !== 1) await logTrx({ trans_id: tid, brand_id: 이전?.brand_id, kind: 'cancel', from_status: 이전상태, to_status: null,
            actor: actor || { type: 'system' },
            // 이력의 일시는 반영 시각이다 — 포스페이가 먼저 취소한 건은 실제 시각을 내용에 같이 적는다
            note: (note || `전체 취소 (${Number(이전?.amount) || 0}원)`) + (시각꼴.test(cancelled_at ?? '') ? ` · 실제 취소 ${cancelled_at}` : '') });
    } catch (e) {
        logger.error(`[취소] 상태 표시 실패 trans_id=${tid}: ${e?.sqlMessage || e?.message || e}`);
    }
    // 핀트리는 원주문 자체에 is_cancel=1 을 찍는다(column 을 바꿔 부른다).
    // 그 행이 곧 취소완료 행이므로 따로 만들면 같은 취소가 두 줄로 보인다.
    if (column === 'is_cancel_trans') await 취소원장행쓰기(tid, cancelled_at);
    // 주문 전체가 취소됐으니 대기 중인 손님 취소요청도 처리됨으로 닫는다(2026-11-20) — 운영에 취소된 주문의 대기 요청 9건이 남아 있었다.
    try {
        await writePool.query(`UPDATE transaction_cancel_requests SET status=1, processed_at=NOW() WHERE trans_id=? AND status=0`, [tid]);
    } catch (e) { /* 요청 테이블이 없어도 취소는 끝났다 */ }
    await applyCancelEffects(tid);
    // 전액 취소된 주문의 후기는 손님 화면에서 내린다(설계 §4.6). 절대 던지지 않는다.
    await hideReviewsForCanceled(tid);
    return true;
};

// 부분취소 실행.
//
// 순서가 중요하다:
//   ① 락 + 검증        — 남은 수량을 넘겨 취소하는 것을 DB 수준에서 막는다
//   ② 원장 먼저 INSERT — idem_key UNIQUE 로 같은 클릭의 이중 실행을 여기서 끊는다
//   ③ PG 호출          — 실제 환불
//   ④ 성공 후 반영     — 줄 누적 · 재고 · 포인트 · 전체취소 표시
//   실패하면 ② 를 지운다. 돈이 안 움직였으므로 같은 키로 다시 시도할 수 있어야 한다.
//
// items: [{ order_id, qty }]
export const cancelLines = async (trans_id, opts = {}) => {
    const 결과 = await withCancelLock(trans_id, () => cancelLinesLocked(trans_id, opts));
    return 결과 ?? { ok: false, message: '같은 주문의 취소가 처리 중입니다. 잠시 후 다시 확인해 주세요.' };
};

// 주문할 때의 배송비 규칙(2026-11-20). transactions.ship_policy 에 {base, free_min} 으로 남긴다(pay.controller).
//   없으면(옛 주문·마이그레이션 전) 지금 몰 설정을 쓴다 — 예전과 같은 동작.
//   예전엔 늘 지금 설정을 읽어서, 주문 뒤 가맹점이 무료배송 기준을 3만원→5만원으로 올리면
//   주문 당시엔 무료였던 남은 금액(3만원대)을 기준 미달로 보고 배송비를 뺐다.
const 배송비규칙 = async (trx) => {
    try {
        const p = trx?.ship_policy ? JSON.parse(trx.ship_policy) : null;
        if (p && typeof p === 'object') return { delivery_fee_default: Number(p.base) || 0, free_ship_min: Number(p.free_min) || 0 };
    } catch (e) { /* 깨진 값이면 지금 설정으로 */ }
    try {
        const [[b]] = await readPool.query(`SELECT setting_obj FROM brands WHERE id=?`, [trx?.brand_id]);
        return JSON.parse(b?.setting_obj ?? '{}');
    } catch (e) { return {}; }
};

// 취소 사유(2026-11-20, 네이버페이 방식) — 'seller'(품절·배송 불가 등 판매자 사정)이면 무료배송 기준이 깨져도 배송비를 빼지 않는다.
//   손님 취소요청을 처리할 때 화면이 'buyer' 로 미리 고른다. 그 밖의 값은 'buyer' 로 본다(예전 동작).
// 배송비 처리(ship_choice) — 빼야 할 배송비가 이번 상품값보다 커서 환불액이 0 이하가 될 때만 쓴다.
//   'waive'     : 배송비를 받지 않고 상품값 전부를 돌려준다(가맹점 부담)
//   'no_refund' : 돌려주지 않고 상품만 주문에서 뺀다(뺀 상품값만큼 배송비를 받은 것으로 기록 — 전체취소 때 함께 돌려준다)
//   없음        : need_ship_choice 로 돌려보내 화면이 고르게 한다. 예전엔 「환불할 금액이 없습니다」로 취소 자체가 막혔다.
// 실제 취소(cancelLinesLocked)와 미리보기(취소미리보기)가 이 한 함수로 계산한다 — 화면에 보인 금액과 실제 환불이 어긋나지 않게.
const 취소계산 = async (state, 요청, { fault = 'buyer', ship_choice = null } = {}) => {
    const tid = Number(state?.trx?.id) || 0;
    const setting = await 배송비규칙(state.trx);

    const 계산 = [];
    for (const req of 요청) {
        const line = state.lines.find((l) => Number(l.id) === req.order_id);
        if (!line) return { ok: false, message: '주문에 없는 상품입니다.' };
        if (req.qty > line.remain_count) {
            return { ok: false, message: `'${line.order_name}' 은(는) ${line.remain_count}개까지 취소할 수 있습니다.` };
        }
        const 금액 = calcCancelAmount(line, req.qty);
        if (금액 === null) return { ok: false, message: '취소 수량이 올바르지 않습니다.' };
        계산.push({ line, qty: req.qty, amount: 금액 });
    }

    // 이번 취소 뒤에 남는 상품가 — 배송비 조정 판단에 쓴다
    const 전체상품가 = state.lines.reduce((s, l) => s + l.merch_amount, 0);
    const 기취소상품가 = state.lines.reduce((s, l) => s + (Number(l.cancel_amount) || 0), 0);
    const 이번상품가 = 계산.reduce((s, c) => s + c.amount, 0);
    const 취소후남은상품가 = Math.max(0, 전체상품가 - 기취소상품가 - 이번상품가);

    const 남는수량 = state.lines.reduce((s, l) => {
        const 이번 = 계산.find((c) => Number(c.line.id) === Number(l.id))?.qty ?? 0;
        return s + (l.remain_count - 이번);
    }, 0);
    const 전체취소 = 남는수량 === 0;
    const 총배송비 = state.lines.reduce((s, l) => s + (Number(l.delivery_fee) || 0), 0);
    // 앞선 부분취소에서 이미 뺀 배송비(transaction_cancels.delivery_fee 음수 합)
    const [[상계]] = await readPool.query(
        `SELECT COALESCE(SUM(CASE WHEN delivery_fee < 0 THEN -delivery_fee ELSE 0 END), 0) AS s FROM transaction_cancels WHERE trans_id=?`, [tid]);
    const [[돌려준]] = await readPool.query(
        `SELECT COALESCE(SUM(CASE WHEN delivery_fee > 0 THEN delivery_fee ELSE 0 END), 0) AS s FROM transaction_cancels WHERE trans_id=?`, [tid]);
    // 이번에 남은 수량이 0 이 되는 줄의 배송비(상품별 배송비 몰에서만 쓰인다). 섬추가비는 주문 전체 몫이라 빼 둔다 —
    //   다른 상품이 그 지역으로 계속 나가기 때문이다(전체취소 때 총배송비로 함께 돌려준다).
    const 섬줄id = 섬추가비줄id(state.lines);
    const 다취소된줄배송비 = 계산
        .filter((c) => c.line.remain_count - c.qty === 0)
        .reduce((s, c) => s + Math.max(0, (Number(c.line.delivery_fee) || 0)
            - (Number(c.line.id) === 섬줄id ? (Number(state.trx?.island_fee) || 0) : 0)), 0);
    let 배송비조정 = calcDeliveryAdjust({ 전체취소, 취소후남은상품가, 총배송비, setting, 이미상계: Number(상계?.s) || 0, 섬추가비: Number(state.trx?.island_fee) || 0,
        다취소된줄배송비, 이미돌려준배송비: Number(돌려준?.s) || 0 });
    // 빼려던 배송비(양수). 화면이 「배송비 3,000원 차감」을 보이는 데 쓴다.
    const 차감예정 = 배송비조정 < 0 ? -배송비조정 : 0;
    // 판매자 사정이면 빼지 않는다
    if (fault === 'seller' && 배송비조정 < 0) 배송비조정 = 0;

    let 배송비처리 = null;
    if (배송비조정 < 0 && 이번상품가 + 배송비조정 <= 0) {
        if (ship_choice === 'waive') { 배송비조정 = 0; 배송비처리 = 'waive'; }
        else if (ship_choice === 'no_refund') { 배송비조정 = -이번상품가; 배송비처리 = 'no_refund'; }
        else {
            return { ok: false, need_ship_choice: true, 상품가: 이번상품가, 배송비: 차감예정,
                message: `남은 상품이 무료배송 기준에 못 미쳐 배송비 ${차감예정.toLocaleString('ko-KR')}원을 받아야 하는데, 취소할 상품값(${이번상품가.toLocaleString('ko-KR')}원)보다 큽니다. 배송비를 받지 않고 환불할지, 환불 없이 상품만 뺄지 골라 주세요.` };
        }
    }
    const 환불액 = Math.max(0, 이번상품가 + 배송비조정);
    if (환불액 <= 0 && 배송비처리 !== 'no_refund') {
        return { ok: false, message: '환불할 금액이 없습니다.' };
    }

    // ── 현금(PG)과 포인트로 나눈다 ─────────────────────────────────────
    // 결제금액 = Σ줄 − 사용 포인트 이다(pay.controller recalcOrderAmount). 그러니 환불액(상품가 기준)을
    // 그대로 PG 에 걸면 포인트로 낸 부분까지 현금으로 돌려주고, 아래에서 포인트도 또 돌려준다(이중 환불).
    // ⚠ 2026-10-19 오픈 전 점검에서 발견 — 이 식 이전엔 PG 에 환불액 전부를 걸었다.
    // 포인트 비율은 상품가 누적 비율(applyCancelEffects 와 같은 값)이다.
    const 비율 = 전체취소 ? 1 : Math.min(1, (기취소상품가 + 이번상품가) / Math.max(1, 전체상품가));
    const 포인트몫 = Math.min(환불액, await 사용포인트몫(tid, state.trx.use_point, 비율));
    // 상한: 아직 PG 에 남아 있는 현금. 앞선 취소들이 현금으로 돌려준 것 = Σ원장 환불액 − 이미 돌려준 사용 포인트.
    const [[앞선]] = await readPool.query(
        `SELECT COALESCE(SUM(cancel_amount), 0) AS s FROM transaction_cancels WHERE trans_id=?`, [tid]);
    const 이미포인트 = await 원장합(tid, 'type=5 AND point>0');
    const 이미현금 = Math.max(0, (Number(앞선?.s) || 0) - 이미포인트);
    const 남은현금 = Math.max(0, (Number(state.trx.amount) || 0) - 이미현금);
    const PG금액 = Math.max(0, Math.min(남은현금, 환불액 - 포인트몫));

    return { ok: true, 계산, 전체취소, 이번상품가, 배송비조정, 차감예정, 배송비처리, fault: fault === 'seller' ? 'seller' : 'buyer',
        환불액, 비율, 포인트몫, PG금액, 이미현금 };
};

// 요청 정리 — 화면이 보낸 items 를 [{order_id, qty}] 로. 0·음수·잘못된 값은 버린다.
const 요청읽기 = (items) => (Array.isArray(items) ? items : [])
    .map((x) => ({ order_id: Number(x?.order_id) || 0, qty: Math.max(0, Number(x?.qty) || 0) }))
    .filter((x) => x.order_id && x.qty);

// 미리보기 — 실제로 취소하지 않고 금액만 계산한다(관리자 확인 단계가 정확한 환불액·배송비 차감을 보이게, 2026-11-20).
export const 취소미리보기 = async (trans_id, { items = [], fault = 'buyer', ship_choice = null } = {}) => {
    const tid = Number(trans_id) || 0;
    const 요청 = 요청읽기(items);
    if (!tid || !요청.length) return { ok: false, message: '취소할 상품과 수량을 선택해 주세요.' };
    const state = await getCancelState(tid);
    if (!state) return { ok: false, message: '주문을 찾을 수 없습니다.' };
    추가상품함께(state.lines, 요청);
    const r = await 취소계산(state, 요청, { fault, ship_choice });
    if (!r.ok) return r;
    return { ok: true, items: r.계산.map((c) => ({ order_id: Number(c.line.id), qty: c.qty, amount: c.amount })),
        merch_amount: r.이번상품가, delivery_adjust: r.배송비조정, delivery_planned: r.차감예정, ship_choice: r.배송비처리,
        amount: r.환불액, pg_amount: r.PG금액, point_amount: r.포인트몫, all_canceled: r.전체취소, fault: r.fault };
};

const cancelLinesLocked = async (trans_id, { items = [], user_id = null, reason = null,
                                             idem_key = null, pgCancel, pgPrecheck = null, allow_shipped = false, actor = null,
                                             fault = 'buyer', ship_choice = null } = {}) => {
    const tid = Number(trans_id) || 0;
    if (!tid) return { ok: false, message: '주문을 찾을 수 없습니다.' };
    const 요청 = 요청읽기(items);
    if (!요청.length) return { ok: false, message: '취소할 상품과 수량을 선택해 주세요.' };

    const state = await getCancelState(tid);
    if (!state) return { ok: false, message: '주문을 찾을 수 없습니다.' };
    if (!state.cancelable) {
        // 출고 이후는 관리자가 '회수 확인'을 붙였을 때만 — 화면(PartialCancelDialog)이 확인 칸을 거쳐 shipped_confirm 을 보낸다.
        if (!(state.cancelable_after_confirm && allow_shipped)) {
            return { ok: false, message: state.shipped
                ? '출고된 주문입니다. 회수 확인 후 「출고된 주문 취소」 확인을 거쳐 취소해 주세요.'
                : '이미 취소되었거나 취소할 수 없는 주문입니다.' };
        }
    }

    // ── 금액 계산 (서버만) ──────────────────────────────────────────────
    // 본상품을 다 취소하면 그 상품의 추가상품도 함께 취소한다(2026-11-20) — 추가상품은 본상품 없이 못 산다(주문 때와 같은 규칙).
    //   화면(관리자 부분취소 창·손님 취소요청 창)도 같은 규칙으로 미리 골라 보여 준다. 여기는 안전망.
    추가상품함께(state.lines, 요청);
    const 결과 = await 취소계산(state, 요청, { fault, ship_choice });
    if (!결과.ok) return 결과;
    const { 계산, 전체취소, 배송비조정, 배송비처리, 환불액, 비율, 포인트몫, PG금액, 이미현금 } = 결과;

    // PG 쪽 취소 내역과 우리 기록이 맞는지 먼저 본다(2026-11-20). 포스페이 콘솔에서 따로 부분취소한 건은
    //   우리 기록에 없어서, 그대로 두면 같은 상품을 여기서 또 취소해 두 번 환불된다. 맞지 않으면 아무것도 하지 않는다.
    if (pgPrecheck) {
        const 확인 = await pgPrecheck({ trx: state.trx, 이미현금 });
        if (확인 && 확인.ok === false) return { ok: false, message: 확인.message };
    }

    // ── 원장 먼저 (중복 클릭 차단) ───────────────────────────────────────
    let cancel_id = 0;
    try {
        const 대표 = 계산[0];
        const [r] = await writePool.query(
            `INSERT INTO transaction_cancels
               (trans_id, order_id, product_id, cancel_count, cancel_amount, delivery_fee, reason, user_id, idem_key)
             VALUES (?,?,?,?,?,?,?,?,?)`,
            [tid, 대표.line.id, 대표.line.product_id,
             계산.reduce((s, c) => s + c.qty, 0), 환불액, 배송비조정, reason, user_id, idem_key]);
        cancel_id = r?.insertId || 0;
    } catch (e) {
        if (e?.code === 'ER_DUP_ENTRY') {
            return { ok: false, message: '이미 처리된 취소 요청입니다.' };
        }
        logger.error(`[부분취소] 원장 기록 실패 trans_id=${tid}: ${e?.sqlMessage || e?.message || e}`);
        return { ok: false, message: '취소 기록에 실패했습니다.' };
    }

    // ── PG 호출 ─────────────────────────────────────────────────────────
    let pg결과 = null;
    try {
        // 포인트로만 낸 부분이면 PG 에 걸 것이 없다(0원 취소는 PG 가 거절한다).
        pg결과 = (pgCancel && PG금액 > 0) ? await pgCancel({ trx: state.trx, amount: PG금액 }) : null;
    } catch (e) {
        // 돈이 안 움직였으니 원장을 지워 같은 키로 다시 시도할 수 있게 한다.
        await writePool.query(`DELETE FROM transaction_cancels WHERE id=?`, [cancel_id]);
        const msg = e?.response?.data?.message || e?.message || 'PG 취소에 실패했습니다.';
        // 응답 통째로 남기지 않는다 — 포스페이 취소 응답의 temp 에 손님 이름·연락처가 실려 와 오류 로그에 전화번호가 남았다(2026-11-06).
        logger.error(`[부분취소] PG 실패 trans_id=${tid}: ${e?.response?.data?.code ?? e?.response?.status ?? ''} ${String(msg).slice(0, 200)}`);
        return { ok: false, message: msg };
    }

    // ⚠ 여기부터는 PG 에서 돈이 이미 나갔다. DB 반영이 실패해도 던지지 않는다 —
    //   던지면 화면은 '실패'인데 환불은 된 상태가 되고, 관리자가 다시 눌러 두 번 환불된다.
    //   실패는 로그에 「수동 확인」으로 남긴다.
    const 반영실패 = [];
    try {
        await writePool.query(
            `UPDATE transaction_cancels SET pg_result=?, cxl_seq=? WHERE id=?`,
            [pg결과 ? JSON.stringify(pg결과).slice(0, 60000) : null,
             pg결과?.cxl_seq ?? null, cancel_id]);
    } catch (e) { 반영실패.push('pg_result'); }

    // ── 반영 ────────────────────────────────────────────────────────────
    for (const c of 계산) {
        try {
            await writePool.query(
                `UPDATE transaction_orders
                    SET cancel_count = cancel_count + ?, cancel_amount = cancel_amount + ?, canceled_at = NOW()
                  WHERE id=?`,
                [c.qty, c.amount, c.line.id]);
        } catch (e) {
            반영실패.push(`order ${c.line.id}`);
            logger.error(`[부분취소] ⚠ PG 환불 후 줄 반영 실패(수동 확인) trans_id=${tid} order_id=${c.line.id} cancel_id=${cancel_id}: ${e?.sqlMessage || e?.message || e}`);
        }
        // 재고는 그 줄이 고른 옵션만, 취소한 수량만큼만 되돌린다.
        // 추가상품 줄(order_groups 안 addon_line=1)은 옵션 재고만 — 본상품 재고는 본상품 줄이 되돌린다.
        let option_ids = [];
        let 추가상품줄 = false;
        try {
            const groups = JSON.parse(c.line.order_groups ?? '[]');
            option_ids = (Array.isArray(groups) ? groups : [])
                .flatMap((g) => (g?.options ?? []).map((o) => Number(o?.id) || 0)).filter(Boolean);
            추가상품줄 = (Array.isArray(groups) ? groups : []).some((g) => Number(g?.addon_line) === 1);
        } catch (e) { option_ids = []; }
        try {
            await restoreStockPartial(tid, { product_id: c.line.product_id, option_ids, qty: c.qty, cancel_id, only_options: 추가상품줄 });
        } catch (e) {
            logger.error(`[부분취소] 재고 복구 실패 trans_id=${tid} order_id=${c.line.id}: ${e?.sqlMessage || e?.message || e}`);
        }
    }

    // 포인트는 환불 비율만큼(위에서 PG 금액을 나눌 때 쓴 것과 같은 누적 비율). 전체취소면 남은 전부를 정산한다.
    //   환불 없이 상품만 뺀 경우(no_refund)는 포인트도 움직이지 않는다 — 돈이 안 나갔으니. 다음 취소의 누적 비율이 따라잡는다.
    if (환불액 > 0 || 전체취소) await applyCancelEffects(tid, { ratio: 비율, restock: false });

    // 고객이 낸 대기 요청을 닫는다. 안 닫으면 이미 처리한 요청이 계속 대기로 남아
    // 관리자가 같은 건을 또 취소하려 든다.
    try {
        for (const c of 계산) {
            await writePool.query(
                `UPDATE transaction_cancel_requests
                    SET status=1, cancel_id=?, processed_at=NOW()
                  WHERE trans_id=? AND order_id=? AND status=0`,
                [cancel_id, tid, c.line.id]);
        }
    } catch (e) {
        logger.error(`[부분취소] 요청 마감 실패 trans_id=${tid}: ${e?.sqlMessage || e?.message || e}`);
    }

    if (!전체취소) {
        // 일부만 취소한 경우 주문은 살아 있다 — 남은 상품은 계속 배송해야 한다.
        // 그런데 trx_status 는 손님이 취소요청할 때 1 로 바뀐 채 그대로다.
        // 그러면 관리자가 이미 처리했는데도 '취소요청' 탭에 영영 남아,
        // 같은 건을 또 취소하려 들게 된다.
        //
        // 남은 대기 요청이 없을 때만 되돌린다 — 손님이 여러 줄을 요청했는데 그중 하나만
        // 처리한 상태라면 아직 취소요청 중인 게 맞다.
        //
        // 되돌릴 값은 5(결제완료)다. 원래 상태를 따로 저장해 두는 칸이 없다.
        // 입고완료(10)였던 주문은 5 로 내려가지만, shopgo 하위 가맹점은 입고 단계를
        // 아예 쓰지 않으므로(메뉴에서 숨김) 실제로 걸리는 경우가 없다.
        try {
            const [[남음]] = await readPool.query(
                `SELECT COUNT(*) AS n FROM transaction_cancel_requests WHERE trans_id=? AND status=0`, [tid]);
            if (!(Number(남음?.n) > 0)) {
                const [되돌림] = await writePool.query(`UPDATE transactions SET trx_status=5 WHERE id=? AND trx_status=1`, [tid]);
                if (되돌림?.affectedRows > 0) {
                    await logTrx({ trans_id: tid, brand_id: state.trx.brand_id, kind: 'status', from_status: 1, to_status: 5,
                        actor: { type: 'system' }, note: '취소요청 처리 뒤 남은 상품은 결제완료로 되돌림' });
                }
            }
        } catch (e) {
            logger.error(`[부분취소] 상태 되돌리기 실패 trans_id=${tid}: ${e?.sqlMessage || e?.message || e}`);
        }
    }
    if (전체취소) {
        try {
            await writePool.query(`UPDATE transactions SET is_cancel_trans=1 WHERE id=?`, [tid]);
        } catch (e) {
            반영실패.push('is_cancel_trans');
            logger.error(`[부분취소] ⚠ PG 환불 후 전체취소 표시 실패(수동 확인) trans_id=${tid}: ${e?.sqlMessage || e?.message || e}`);
        }
        // 부분취소를 거듭해 결국 전부 취소된 경우도 관리자 '취소완료' 탭에 잡혀야 한다.
        // 이 자리는 markCanceled 를 거치지 않으므로 원장 행이 안 생겨,
        // 취소요청 탭에서도 빠지고 취소완료 탭에도 없어 주문이 통째로 사라졌다.
        //
        // ⚠ 여기서 markCanceled 를 부르면 안 된다.
        //   그쪽은 applyCancelEffects 를 restock:true 로 부르는데, 부분취소는 이미 줄 단위로
        //   (restoreStockPartial) 재고를 되돌려 놨다. 재고를 두 번 되돌릴 위험이 있다.
        //   포인트 정산도 바로 위에서 비율 1 로 끝냈다. 그래서 원장 행만 남긴다.
        await 취소원장행쓰기(tid);
    }
    // 전부 취소된 줄의 후기는 손님 화면에서 내린다(설계 §4.6). 수량 일부만 취소면 그대로. 절대 던지지 않는다.
    await hideReviewsForCanceled(tid);
    await logTrx({ trans_id: tid, brand_id: state.trx.brand_id, kind: 'cancel', from_status: Number(state.trx.trx_status), to_status: null,
        actor: actor || (user_id ? { type: 'admin', id: user_id } : { type: 'system' }),
        note: `${전체취소 ? '전체' : '부분'} 취소 ${환불액}원(PG ${PG금액}원 · 포인트 ${포인트몫}P) — ` + 계산.map((c) => `${c.line.order_name ?? c.line.product_id} ${c.qty}개`).join(', ')
            + (결과.fault === 'seller' ? ' / 판매자 사정(배송비 차감 없음)' : '')
            + (배송비처리 === 'waive' ? ' / 배송비 받지 않음' : 배송비처리 === 'no_refund' ? ' / 환불 없이 상품만 뺌' : '')
            + (reason ? ` / 사유: ${String(reason).slice(0, 120)}` : '') + (state.shipped ? ' / 출고 후 취소(회수 확인)' : '') });
    return { ok: true, cancel_id, amount: 환불액, pg_amount: PG금액, point_amount: 포인트몫,
             delivery_adjust: 배송비조정, all_canceled: 전체취소, ...(반영실패.length ? { warning: 반영실패 } : {}) };
};

// ── 부분취소·일부 취소요청을 목록·대시보드에 드러내는 공용 함수(2026-11-20) ─────────────


// 그 몰에서 처리 안 한 취소요청이 걸린 주문 / 일부만 취소된 주문의 id(살아 있는 주문만).
//   목록 조건에 EXISTS 를 OR 로 붙였더니(요청대기식) 주문이 100만 건 넘는 몰에서 인덱스를 못 타 3ms → 5초가 됐다(2026-11-20 검토에서 발견).
//   요청·취소 원장은 작은 테이블이라 먼저 id 를 찾고, 없으면 목록 조건을 예전 그대로 둔다(대부분의 몰).
export const 요청대기주문 = async (brand_id) => {
    try {
        const [rows] = await readPool.query(
            `SELECT r.trans_id FROM transaction_cancel_requests r JOIN transactions t ON t.id=r.trans_id
              WHERE r.status=0 AND t.brand_id=? AND t.is_cancel=0 AND t.is_cancel_trans=0 GROUP BY r.trans_id LIMIT 2000`, [Number(brand_id) || 0]);
        return rows.map((r) => Number(r.trans_id)).filter(Boolean);
    } catch (e) { return []; }   // 테이블이 없으면 예전 조건으로
};
export const 부분취소주문 = async (brand_id) => {
    try {
        const [rows] = await readPool.query(
            `SELECT tc.trans_id FROM transaction_cancels tc JOIN transactions t ON t.id=tc.trans_id
              WHERE t.brand_id=? AND t.is_cancel=0 AND t.is_cancel_trans=0 GROUP BY tc.trans_id LIMIT 2000`, [Number(brand_id) || 0]);
        return rows.map((r) => Number(r.trans_id)).filter(Boolean);
    } catch (e) { return []; }
};
// id 목록 조건(숫자만 들어간다). 비면 null.
export const 주문목록식 = (ids, t = 'transactions') => {
    const 숫자 = [...new Set((ids ?? []).map((x) => Number(x) || 0).filter((x) => x > 0))];
    return 숫자.length ? `${t}.id IN (${숫자.join(',')})` : null;
};

// 부분취소로 돌려준 **현금**(PG) — 주문별. 원장 환불액(cancel_amount)에는 포인트로 돌려준 몫도 들어 있어,
//   결제금액(amount = Σ줄 − 사용 포인트, 현금)에서 빼려면 포인트 몫을 빼야 한다.
//   ids: transactions.id 목록 → { [trans_id]: { cash, point, at } }  — at: 마지막 부분취소 시각(엑셀 「취소시간」, 2026-11-21)
export const 부분환불합 = async (ids) => {
    const 목록 = [...new Set((ids ?? []).map((x) => Number(x) || 0).filter(Boolean))];
    const 결과 = {};
    if (!목록.length) return 결과;
    const ph = 목록.map(() => '?').join(',');
    const [환불] = await readPool.query(
        `SELECT trans_id, SUM(cancel_amount) AS s, DATE_FORMAT(MAX(created_at), '%Y-%m-%d %H:%i:%s') AS at
           FROM transaction_cancels WHERE trans_id IN (${ph}) GROUP BY trans_id`, 목록);
    if (!환불.length) return 결과;
    const 있는 = 환불.map((r) => Number(r.trans_id));
    const [포인트] = await readPool.query(
        `SELECT trans_id, SUM(point) AS p FROM points WHERE trans_id IN (${있는.map(() => '?').join(',')}) AND type=5 AND point>0 GROUP BY trans_id`, 있는);
    for (const r of 환불) {
        const p = Number(포인트.find((x) => Number(x.trans_id) === Number(r.trans_id))?.p) || 0;
        const 전체 = Number(r.s) || 0;
        결과[r.trans_id] = { cash: Math.max(0, 전체 - p), point: Math.min(전체, p), at: r.at ?? null };
    }
    return 결과;
};

// 목록 줄(transactions 행, .orders 붙은 것)에 부분취소·취소요청 정보를 싣는다. 실패해도 목록은 그대로 낸다.
//   partial_refund       : 부분취소로 돌려준 현금(살아 있는 주문만)
//   partial_refund_point : 그중 포인트로 돌려준 몫
//   partial_cancelled_at : 마지막으로 부분취소한 시각(엑셀 「취소시간」 — 전체취소 시각 cancelled_at 은 목록이 따로 붙인다)
//   cancel_request_count : 아직 처리 안 한 취소요청 수량 합(일부 요청이면 주문 상태는 그대로다)
//   orders[].requested_count : 줄마다 요청 수량
export const 부분취소정보붙이기 = async (rows) => {
    const 줄들 = (rows ?? []).filter((t) => t && Number(t.is_cancel) !== 1);
    if (!줄들.length) return rows;
    try {
        const 살아있는 = 줄들.filter((t) => Number(t.is_cancel_trans) !== 1).map((t) => t.id);
        const 합 = await 부분환불합(살아있는);
        for (const t of 줄들) {
            const h = 합[t.id];
            if (h && Number(t.is_cancel_trans) !== 1) { t.partial_refund = h.cash; t.partial_refund_point = h.point; t.partial_cancelled_at = h.at; }
        }
        const ids = 줄들.map((t) => Number(t.id)).filter(Boolean);
        const [요청] = await readPool.query(
            `SELECT trans_id, order_id, SUM(req_count) AS n FROM transaction_cancel_requests WHERE trans_id IN (${ids.map(() => '?').join(',')}) AND status=0 GROUP BY trans_id, order_id`, ids);
        for (const t of 줄들) {
            const 내것 = 요청.filter((r) => Number(r.trans_id) === Number(t.id));
            t.cancel_request_count = 내것.reduce((s, r) => s + (Number(r.n) || 0), 0);
            for (const o of t.orders ?? []) {
                o.requested_count = Number(내것.find((r) => Number(r.order_id) === Number(o.id))?.n) || 0;
            }
        }
    } catch (e) {
        logger.error(`[부분취소 정보] 조회 실패(목록은 그대로): ${e?.sqlMessage || e?.message || e}`);
    }
    return rows;
};

// 처리 안 한 취소요청을 닫는다 — 관리자가 「요청 거절」을 누르거나, 요청이 있는 주문의 상태를 직접 바꿀 때.
//   status=2(거절·닫힘). 예전엔 관리자가 상태를 바꿔도 요청 기록이 대기로 남아, 다음에 취소 창을 열면 그 요청이 미리 채워졌다.
//   돌려줌: 닫은 줄 수
export const 취소요청닫기 = async (trans_id) => {
    const tid = Number(trans_id) || 0;
    if (!tid) return 0;
    try {
        const [r] = await writePool.query(
            `UPDATE transaction_cancel_requests SET status=2, processed_at=NOW() WHERE trans_id=? AND status=0`, [tid]);
        return r?.affectedRows || 0;
    } catch (e) {
        logger.error(`[취소요청 닫기] 실패 trans_id=${tid}: ${e?.sqlMessage || e?.message || e}`);
        return 0;
    }
};
