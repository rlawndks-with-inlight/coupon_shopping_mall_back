'use strict';
// 링크결제(2026-12-23) — 손님이 주문서에서 「링크결제」를 고르면 결제창을 여는 대신 결제 주소를 준다.
//
// 흐름
//   1. 주문을 결제대기로 저장하고 포스페이에 링크를 만든다(링크만들기). 주소는 그때 한 번만 온다 — 저장하지 않고 화면에 준다.
//   2. 손님이 휴대폰으로 열거나 다른 사람에게 보내 결제한다.
//   3. 결제되면 주문을 결제완료로 바꾼다. 아는 길이 셋이고 어느 쪽이 먼저 와도 한 번만 반영된다.
//        · 기다리는 화면이 몇 초마다 묻는다(링크상태)   · 1분마다 도는 정기 확인(링크정기확인)   · 포스페이 통지(forspayCallback)
//
// 우리 주문과 포스페이 링크는 forspay_payment_links 로 잇는다. 포스페이는 링크마다 자기 주문번호(FPLINK…)를 쓴다 —
// 결제가 확정되면 그 번호를 transactions.pay_link_ord 에 적고, 취소·환불·대조는 결제주문번호()로 그 번호를 쓴다(pay-group.js).
//
// 결제에 실패하면 포스페이가 링크를 닫고 새 링크를 스스로 만든다(최대 3번째까지, parent_link_id 로 이어진다).
// 새 링크의 주소는 우리에게 오지 않는다 — 손님은 결제하던 화면에서 다시 시도하거나, 우리 화면에서 「새 링크 받기」를 누른다.
//
// 돈이 움직였는지는 언제나 거래 조회 + settleForspayTransaction 이 정한다. 링크 상태(paid)는 물어볼 때를 알려 줄 뿐이다.
import crypto from 'crypto';
import { writePool } from '../../config/db-pool.js';
import { hasColumn } from '../query-util.js';
import { withCancelLock } from '../cancel.js';
import { 우리결제번호 } from '../pay-group.js';
import { createPaymentLink, getPaymentLink, listPaymentLinks, cancelPaymentLink, getTransaction } from './forspay.js';
import { logTrx } from '../trx-log.js';
import logger from '../winston/index.js';
import { errText } from '../util.js';

export const 링크유효분 = 30;        // 재고를 잡아 두는 시간이기도 하다. 버려진 결제대기 정리(60분)보다 짧아야 한다.
export const 링크발급최대 = 5;       // 한 주문에 우리가 만들어 주는 링크 수(포스페이가 자동으로 만든 것은 세지 않는다)
const 시도최대 = 3;                  // 포스페이가 실패 뒤 자동으로 이어 주는 횟수(문서)
const 열린상태 = ['created', 'sent', 'opened'];
const 결제됨단계 = (trx) => Number(trx?.trx_status) >= 5 || Number(trx?.trx_status) === 1;
const 쉬기 = (ms) => new Promise((r) => setTimeout(r, ms));

// 표·칸이 준비됐는가(마이그레이션 2026-12-23). 아니면 링크결제만 막히고 나머지는 그대로 돈다.
export const 링크준비됨 = () => hasColumn('transactions', 'pay_link_ord');

// 기다리는 화면이 이 주문의 링크를 다룰 자격. 주문을 만든 응답에만 실린다 — 주문번호만 안다고 남의 링크를 닫거나 다시 받지 못하게.
export const 링크토큰 = (pay_ord) => crypto.createHmac('sha256', String(process.env.JWT_SECRET ?? '')).update(`paylink:${pay_ord}`).digest('hex').slice(0, 40);
export const 링크토큰맞나 = (pay_ord, token) => {
    const a = Buffer.from(링크토큰(pay_ord)); const b = Buffer.from(String(token ?? ''));
    return a.length === b.length && crypto.timingSafeEqual(a, b);
};

// 포스페이 시각(ISO, +09:00) → DB 에 넣는 한국 시각
const 한국시각 = (iso) => {
    const t = Date.parse(iso ?? '');
    return Number.isFinite(t) ? new Date(t + 9 * 60 * 60 * 1000).toISOString().slice(0, 19).replace('T', ' ') : null;
};
const 오류코드 = (e) => Number(e?.response?.data?.code) || Number(e?.response?.status) || 0;

// ── 기록 ────────────────────────────────────────────────────────────────────
// 쓰고 바로 읽으므로 쓰기 쪽 연결로 읽는다.
const 열 = `*, TIMESTAMPDIFF(SECOND, NOW(), expires_at) AS 남은초`;
const 링크들 = async (pay_ord) => (await writePool.query(
    `SELECT ${열} FROM forspay_payment_links WHERE pay_ord=? ORDER BY id ASC`, [pay_ord]))[0];
const 줄읽기 = async (id) => (await writePool.query(`SELECT ${열} FROM forspay_payment_links WHERE id=?`, [id]))[0][0];

const 줄넣기 = async (brand_id, pay_ord, l, { 무시 = false } = {}) => {
    const 닫힘 = ['expired', 'cancelled'].includes(l.status);
    await writePool.query(
        `INSERT ${무시 ? 'IGNORE ' : ''}INTO forspay_payment_links
           (brand_id, pay_ord, link_id, link_ord, parent_link_id, attempt_no, amount, status, cancel_reason, expires_at, opened_at, paid_at, closed_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?, ${닫힘 ? 'NOW()' : 'NULL'})`,
        [brand_id, pay_ord, Number(l.id), String(l.ord_num), l.parent_link_id ?? null, Number(l.attempt_no) || 1, Number(l.amount) || 0,
            String(l.status ?? 'created'), l.cancel_reason ?? null, 한국시각(l.expires_at), 한국시각(l.opened_at), 한국시각(l.paid_at)]);
    const [[row]] = await writePool.query(`SELECT ${열} FROM forspay_payment_links WHERE link_ord=?`, [String(l.ord_num)]);
    return row;
};
const 줄갱신 = async (row, l) => {
    const 상태 = String(l?.status ?? row.status);
    // SET 은 왼쪽부터 계산된다 — final_checked 는 바뀌기 전 status 를 봐야 하므로 맨 앞에 둔다(결제됨으로 바뀌는 순간 「반영할 것」이 된다)
    await writePool.query(
        `UPDATE forspay_payment_links
            SET final_checked=IF(?='paid' AND status<>'paid', 0, final_checked), status=?, cancel_reason=?,
                expires_at=COALESCE(?, expires_at), opened_at=COALESCE(?, opened_at), paid_at=COALESCE(?, paid_at),
                closed_at=${['expired', 'cancelled'].includes(상태) ? 'COALESCE(closed_at, NOW())' : 'NULL'}
          WHERE id=?`,
        [상태, 상태, l?.cancel_reason ?? null, 한국시각(l?.expires_at), 한국시각(l?.opened_at), 한국시각(l?.paid_at), row.id]);
    return await 줄읽기(row.id);
};
const 끝냄 = (row) => writePool.query(`UPDATE forspay_payment_links SET final_checked=1 WHERE id=?`, [row.id]);

// 포스페이 주문번호(FPLINK…)로 링크 기록 찾기 — 통지가 이 번호로 온다
export const 링크찾기 = async (link_ord) => {
    if (!link_ord || !(await 링크준비됨())) return null;
    const [[row]] = await writePool.query(`SELECT ${열} FROM forspay_payment_links WHERE link_ord=? LIMIT 1`, [String(link_ord)]);
    return row ?? null;
};
// 이 승인이 정말 이 주문의 링크로 난 것인가. 정산이 남의 승인을 씌우지 않게 기록으로만 판단한다.
export const 이주문의링크인가 = async (trx, link_ord) => {
    const row = await 링크찾기(link_ord);
    return !!row && row.pay_ord === 우리결제번호(trx) && Number(row.brand_id) === Number(trx?.brand_id);
};
export const 링크주문인가 = async (trx) => {
    if (!(await 링크준비됨())) return false;
    const [[r]] = await writePool.query(`SELECT id FROM forspay_payment_links WHERE pay_ord=? LIMIT 1`, [우리결제번호(trx)]);
    return !!r;
};

// ── 만들기 ──────────────────────────────────────────────────────────────────
// 반환: { url, remain_sec, issue }. issue = 이 주문의 몇 번째 링크인가(화면이 자기 링크가 아직 최신인지 본다). 실패하면 던진다(부르는 쪽이 주문을 정리한다).
export const 링크만들기 = async ({ app_key, brand_id, pay_ord, amount, item_name, buyer_name }) => {
    const 있던것 = (await 링크들(pay_ord)).filter((r) => !r.parent_link_id).length;
    if (있던것 >= 링크발급최대) { const e = new Error('링크 발급 횟수 초과'); e.횟수초과 = true; throw e; }
    // 통신이 끊겼을 때 같은 열쇠로 다시 보내면 처음 만든 링크를 그대로 돌려준다(24시간) — 링크가 두 개 생기지 않는다
    const idempotency_key = `${pay_ord}-${있던것 + 1}-${crypto.randomBytes(4).toString('hex')}`;
    let l = null;
    for (let 번 = 1; ; 번++) {
        try {
            l = await createPaymentLink({ app_key, amount, item_name, buyer_name, expires_minutes: 링크유효분, idempotency_key });
            break;
        } catch (e) {
            const 다시해볼것 = !e?.response || [990, 1003].includes(오류코드(e));
            if (번 >= 2 || !다시해볼것) throw e;
            await 쉬기(1200);
        }
    }
    if (!l?.id || !l?.ord_num || !l?.url) throw new Error(`링크 응답이 비었습니다: ${JSON.stringify({ ...l, url: l?.url ? '(있음)' : '(없음)' }).slice(0, 300)}`);
    try {
        if (Number(l.amount) !== Number(amount)) throw new Error(`링크 금액 불일치 요청=${amount} 응답=${l.amount}`);
        await 줄넣기(brand_id, pay_ord, l);
    } catch (e) {
        // 우리 기록에 없는 링크로 결제되면 주문과 이을 수 없다 — 주소를 내보내지 않고 닫는다
        try { await cancelPaymentLink({ app_key, id: l.id }); } catch (e2) { logger.error(`[링크결제] 기록 실패 뒤 링크 닫기도 실패 link=${l.id} ${errText(e2)}`); }
        throw e;
    }
    const 남음 = Math.round((Date.parse(l.expires_at) - Date.now()) / 1000);
    return { url: l.url, remain_sec: 남음 > 0 && 남음 <= 링크유효분 * 60 ? 남음 : 링크유효분 * 60, issue: 있던것 + 1 };
};

// ── 확인 ────────────────────────────────────────────────────────────────────
// 포스페이 조회 한도는 키마다 분당 60회이고 결제창 열기·대조도 같은 키를 쓴다. 링크 확인은 몰 전체에서 분당 15회쯤만 쓴다:
// 열린 링크가 2개까지는 10초마다, 그보다 많으면 그만큼 뜸하게. 여러 화면·프로세스가 동시에 와도 한 번만 묻는다(칸을 먼저 바꾼 쪽).
const 물을차례 = async (row, 강제) => {
    let 간격 = 0;
    if (!강제) {
        const [[c]] = await writePool.query(
            `SELECT COUNT(*) AS n FROM forspay_payment_links WHERE brand_id=? AND status IN (?) AND expires_at > NOW()`, [row.brand_id, 열린상태]);
        간격 = Math.max(10, (Number(c?.n) || 0) * 4);
    }
    const [r] = await writePool.query(
        `UPDATE forspay_payment_links SET checked_at=NOW() WHERE id=? AND (?=0 OR checked_at IS NULL OR checked_at < NOW() - INTERVAL ? SECOND)`,
        [row.id, 간격, 간격]);
    return 강제 || Number(r?.affectedRows) > 0;
};

// 결제 실패로 닫힌 링크 뒤에 포스페이가 이어 만든 링크. 기록에 있으면 그것을, 없으면(물어 = true) 목록에서 찾아 기록한다.
const 이어진링크 = async (row, { app_key, 물어 }) => {
    const [[있음]] = await writePool.query(
        `SELECT ${열} FROM forspay_payment_links WHERE parent_link_id=? AND brand_id=? ORDER BY id DESC LIMIT 1`, [row.link_id, row.brand_id]);
    if (있음) return 있음;
    if (!물어 || Number(row.attempt_no) >= 시도최대) return null;
    const 어제 = new Date(Date.now() + (9 - 24) * 60 * 60 * 1000).toISOString().slice(0, 10);
    const 찾음 = (await listPaymentLinks({ app_key, from: 어제 })).find((l) => Number(l.parent_link_id) === Number(row.link_id));
    return 찾음 ? await 줄넣기(row.brand_id, row.pay_ord, 찾음, { 무시: true }) : null;
};

// 결제된 링크를 주문에 반영한다. 반영됐거나 더 할 일이 없으면 true.
export const 링크결제반영 = async (row, { app_key, 정산, txn = null }) => {
    const [[trx]] = await writePool.query(
        `SELECT * FROM transactions WHERE ord_num=? AND IFNULL(is_cancel,0)=0 ORDER BY id DESC LIMIT 1`, [row.pay_ord]);
    if (!trx) { logger.error(`[링크결제] 결제됐는데 주문이 없음 link=${row.link_ord} pay_ord=${row.pay_ord} — 확인 필요`); return false; }
    if (결제됨단계(trx)) {
        if (trx.pay_link_ord && String(trx.pay_link_ord) !== String(row.link_ord)) {
            // 이미 다른 링크로 결제된 주문이 또 결제됐다. 자동으로 돌려주지 않는다 — 가맹점이 이력을 보고 포스페이에서 환불한다.
            logger.error(`[링크결제] 한 주문이 두 번 결제됨 trans_id=${trx.id} 처음=${trx.pay_link_ord} 또=${row.link_ord} ${row.amount}원 — 환불 확인 필요`);
            await logTrx({ trans_id: trx.id, brand_id: trx.brand_id, kind: 'status', from_status: Number(trx.trx_status), to_status: Number(trx.trx_status), actor: { type: 'system' },
                note: `링크결제가 한 번 더 결제됨 — ${Number(row.amount).toLocaleString('ko-KR')}원, 포스페이 주문번호 ${row.link_ord}. 포스페이에서 이 결제를 환불해 주세요.` });
        }
        await 끝냄(row);
        return true;
    }
    let 승인 = txn;
    if (!승인) {
        try { 승인 = await getTransaction({ app_key, ord_num: row.link_ord, timeout: 8000 }); }
        catch (e) { logger.error(`[링크결제] 거래 조회 실패 link=${row.link_ord} trans_id=${trx.id}: ${e?.response?.status ?? e?.code ?? e?.message}`); return false; }
    }
    if (!(await 정산(trx.id, 승인))) {
        logger.error(`[링크결제] 결제됐는데 주문에 반영하지 못함 link=${row.link_ord} trans_id=${trx.id} 상태=${승인?.status} — 다시 시도한다`);
        return false;
    }
    await 끝냄(row);
    return true;
};

// 이 주문의 링크가 지금 어떤 상태인가. 필요하면 포스페이에 묻고, 결제됐으면 주문에 반영한다.
//   반환 state: waiting(기다림) · opened(손님이 엶) · paid · checking(결제됐고 반영 중) · failed(결제 실패, 이어진 링크 없음)
//              · expired · closed · none
//         retry: 결제에 한 번 실패해 포스페이가 새 링크로 이어 준 상태 — 우리가 준 주소는 이미 닫혔다
//         모름: 강제로 물었는데 답을 못 받음(이때는 새 링크를 만들면 안 된다)
export const 링크상태 = async (trx, { app_key, 정산, 강제 = false } = {}) => {
    if (결제됨단계(trx)) return { state: 'paid' };
    const rows = await 링크들(우리결제번호(trx));
    const 우리것 = rows.filter((r) => !r.parent_link_id);
    let 지금 = 우리것[우리것.length - 1];
    if (!지금) return { state: 'none' };
    const issue = 우리것.length;
    let 모름 = false;
    for (let i = 0; i <= 시도최대; i++) {
        const 실패닫힘 = 지금.status === 'cancelled' && 지금.cancel_reason === 'payment_failed';
        const 물음 = (열린상태.includes(지금.status) || 실패닫힘 || 지금.status === 'paid') ? await 물을차례(지금, 강제) : false;
        if (열린상태.includes(지금.status) && 물음) {
            try { 지금 = await 줄갱신(지금, await getPaymentLink({ app_key, id: 지금.link_id })); }
            catch (e) { 모름 = true; logger.error(`[링크결제] 상태 조회 실패 link=${지금.link_id}: ${e?.response?.status ?? e?.code ?? e?.message}`); break; }
        }
        if (지금.status === 'paid') {
            return { state: 물음 && await 링크결제반영(지금, { app_key, 정산 }) ? 'paid' : 'checking', row: 지금, issue };
        }
        if (!(지금.status === 'cancelled' && 지금.cancel_reason === 'payment_failed')) break;
        let 다음 = null;
        try { 다음 = await 이어진링크(지금, { app_key, 물어: 물음 }); }
        catch (e) { 모름 = true; logger.error(`[링크결제] 이어진 링크 조회 실패 link=${지금.link_id}: ${e?.response?.status ?? e?.code ?? e?.message}`); break; }
        if (!다음) break;
        지금 = 다음;
    }
    const 남은초 = Math.max(0, Number(지금.남은초) || 0);
    const 공통 = { row: 지금, issue, remain_sec: 남은초, retry: !!지금.parent_link_id, ...(모름 ? { 모름: true } : {}) };
    if (지금.status === 'opened') return { ...공통, state: 'opened' };
    if (열린상태.includes(지금.status)) return { ...공통, state: 'waiting' };
    if (지금.status === 'expired') return { ...공통, state: 'expired' };
    return { ...공통, state: 지금.cancel_reason === 'payment_failed' ? 'failed' : 'closed' };
};

// 문자로 (다시) 보내도 되는 링크인가 — 우리가 준 마지막 링크가 아직 열려 있을 때만. 포스페이에는 묻지 않는다(기다리는 화면이 계속 묻고 있다).
//   반환: { issue, remain_sec } · 보내면 안 되면 null
export const 보낼링크 = async (trx) => {
    if (Number(trx?.trx_status) !== 0 || Number(trx?.is_cancel_trans) === 1) return null;
    const 우리것 = (await 링크들(우리결제번호(trx))).filter((r) => !r.parent_link_id);
    const 끝 = 우리것[우리것.length - 1];
    return 끝 && 열린상태.includes(끝.status) && Number(끝.남은초) >= 60 ? { issue: 우리것.length, remain_sec: Number(끝.남은초) } : null;
};

// ── 닫기 · 다시 받기 ─────────────────────────────────────────────────────────
// 열린 링크를 닫는다. 닫지 못했으면 새로 만들면 안 된다 — 링크 두 개가 살아 있으면 두 번 결제될 수 있다.
//   반환: { ok: true } · { paid: true } · { ok: false, message }
const 지금못함 = '링크 상태를 확인하지 못했습니다. 잠시 후 다시 시도해 주세요.';
const 결제중 = '지금 이 링크로 결제가 진행되고 있습니다. 잠시 후 다시 확인해 주세요.';
const 열린링크닫기 = async (trx, 도구) => {
    const s = await 링크상태(trx, { ...도구, 강제: true });
    if (s.state === 'paid') return { paid: true };
    if (s.state === 'checking') return { ok: false, message: 결제중 };
    if (s.모름) return { ok: false, message: 지금못함 };
    if (!s.row || !열린상태.includes(s.row.status)) return { ok: true };
    try {
        await 줄갱신(s.row, await cancelPaymentLink({ app_key: 도구.app_key, id: s.row.link_id }));
        return { ok: true };
    } catch (e) {
        const code = 오류코드(e);
        if (code === 1003) return { ok: false, message: 결제중 };
        if (code === 1001) {   // 그 사이 결제·만료·실패로 닫혔다 — 다시 보고 판단한다
            const 다시 = await 링크상태(trx, { ...도구, 강제: true });
            if (다시.state === 'paid') return { paid: true };
            if (['expired', 'closed', 'failed'].includes(다시.state) && !다시.모름) return { ok: true };
        }
        logger.error(`[링크결제] 링크 닫기 실패 link=${s.row.link_id}: ${errText(e)}`);
        return { ok: false, message: 지금못함 };
    }
};

const 주문다시읽기 = async (id) => (await writePool.query(`SELECT * FROM transactions WHERE id=?`, [id]))[0][0];
const 잠금중 = '같은 주문을 처리하고 있습니다. 잠시 후 다시 시도해 주세요.';
const 지난주문 = '결제 시간이 지난 주문입니다. 주문서에서 다시 주문해 주세요.';

// 새 링크 받기 — 앞 링크를 닫고 같은 주문으로 하나 더 만든다
export const 링크다시받기 = async (trx, { app_key, 정산, amount }) => (await withCancelLock(trx.id, async () => {
    const 지금 = await 주문다시읽기(trx.id);
    if (결제됨단계(지금)) return { state: 'paid' };
    if (Number(지금?.trx_status) !== 0 || Number(지금?.is_cancel_trans) === 1) return { ok: false, message: 지난주문 };
    const 닫음 = await 열린링크닫기(지금, { app_key, 정산 });
    if (닫음.paid) return { state: 'paid' };
    if (!닫음.ok) return 닫음;
    try {
        return { state: 'waiting', ...(await 링크만들기({ app_key, brand_id: 지금.brand_id, pay_ord: 우리결제번호(지금), amount, item_name: 지금.item_name, buyer_name: trx.buyer_name })) };
    } catch (e) {
        if (e?.횟수초과) return { ok: false, message: '링크를 더 만들 수 없습니다. 주문서에서 다시 주문해 주세요.' };
        logger.error(`[링크결제] 새 링크 만들기 실패 trans_id=${trx.id}: ${errText(e)}`);
        return { ok: false, message: '새 링크를 만들지 못했습니다. 잠시 후 다시 시도해 주세요.' };
    }
})) ?? { ok: false, message: 잠금중 };

// 그만두기 — 링크를 닫고 주문을 미완료로 정리한다(손님이 다른 결제수단으로 다시 주문하러 간다)
export const 링크그만두기 = async (trx, { app_key, 정산, 주문정리 }) => (await withCancelLock(trx.id, async () => {
    const 지금 = await 주문다시읽기(trx.id);
    if (결제됨단계(지금)) return { state: 'paid' };
    const 닫음 = await 열린링크닫기(지금, { app_key, 정산 });
    if (닫음.paid) return { state: 'paid' };
    if (!닫음.ok) return 닫음;
    await 주문정리(지금);
    return { state: 'closed' };
})) ?? { ok: false, message: 잠금중 };

// ── 정기 확인(1분마다, 대표 프로세스 하나) ────────────────────────────────────
// 손님이 기다리는 화면을 닫았거나 다른 사람이 결제한 경우를 잡는다. 보는 것:
//   · 열려 있는 링크            · 결제됐는데 아직 주문에 반영되지 않은 링크(2시간까지, 그 뒤는 3시간마다 도는 대조가 본다)
//   · 결제 실패로 닫힌 링크      → 포스페이가 이어 만든 링크를 찾는다
//   · 닫히거나 만료된 지 10분 된 링크 → 한 번만 더 본다. 카드사 화면에 있던 손님이 뒤늦게 끝내면 닫힌 링크도 결제됨이 된다(문서)
const 몰별한번최대 = 15;
let 도는중 = false;
export const 링크정기확인 = async ({ 정산, 키찾기, 최대 = 40 } = {}) => {
    if (도는중 || !(await 링크준비됨())) return null;
    도는중 = true;
    const 셈 = { 확인: 0, 결제반영: 0 };
    try {
        const [rows] = await writePool.query(
            `SELECT ${열.replace('*', 'l.*').replace('expires_at', 'l.expires_at')},
                    (l.status IN ('expired','cancelled') AND l.closed_at < NOW() - INTERVAL 10 MINUTE) AS 마지막확인
               FROM forspay_payment_links l
              WHERE l.created_at > NOW() - INTERVAL 2 DAY
                AND (l.checked_at IS NULL OR l.checked_at < NOW() - INTERVAL 55 SECOND)
                AND ( l.status IN ('created','sent','opened')
                   OR (l.status='paid' AND l.final_checked=0 AND COALESCE(l.paid_at, l.created_at) > NOW() - INTERVAL 2 HOUR)
                   OR (l.status='cancelled' AND l.cancel_reason='payment_failed' AND l.attempt_no < ? AND l.closed_at > NOW() - INTERVAL 40 MINUTE
                       AND NOT EXISTS (SELECT 1 FROM forspay_payment_links c WHERE c.parent_link_id=l.link_id AND c.brand_id=l.brand_id))
                   OR (l.status IN ('expired','cancelled') AND l.final_checked=0 AND l.closed_at < NOW() - INTERVAL 10 MINUTE) )
              ORDER BY l.checked_at ASC, l.id ASC LIMIT ?`, [시도최대, 최대]);
        const 몰별 = new Map(), 키들 = new Map();
        for (const r of rows) {
            const n = 몰별.get(r.brand_id) || 0;
            if (n >= 몰별한번최대) continue;
            몰별.set(r.brand_id, n + 1);
            try {
                if (!키들.has(r.brand_id)) 키들.set(r.brand_id, await 키찾기(r.brand_id));
                const app_key = 키들.get(r.brand_id);
                if (!app_key) continue;
                await 물을차례(r, true);
                셈.확인++;
                let 지금 = r;
                if (r.status !== 'paid') 지금 = await 줄갱신(r, await getPaymentLink({ app_key, id: r.link_id }));
                if (지금.status === 'paid') { if (await 링크결제반영(지금, { app_key, 정산 })) 셈.결제반영++; continue; }
                if (지금.status === 'cancelled' && 지금.cancel_reason === 'payment_failed') await 이어진링크(지금, { app_key, 물어: true });
                if (Number(r.마지막확인) === 1) await 끝냄(r);
            } catch (e) {
                logger.error(`[링크결제] 정기 확인 실패 link=${r.link_id}: ${e?.response?.status ?? ''} ${e?.sqlMessage || e?.message || e}`);
            }
        }
        if (셈.결제반영) logger.info(`[링크결제] 정기 확인으로 결제완료 ${셈.결제반영}건`);
    } catch (e) {
        logger.error(`[링크결제] 정기 확인 오류: ${e?.sqlMessage || e?.message || e}`);
    } finally { 도는중 = false; }
    return 셈;
};

// 버려진 결제대기 정리(cleanup-abandoned)에서 빼는 조건 — 링크가 아직 살아 있는 주문은 손님이 결제하는 중이다
export const 링크살아있음식 = (t = 'transactions') =>
    `EXISTS (SELECT 1 FROM forspay_payment_links l WHERE l.pay_ord = COALESCE(${t}.pay_group, ${t}.ord_num) AND l.status IN ('created','sent','opened') AND l.expires_at > NOW())`;
