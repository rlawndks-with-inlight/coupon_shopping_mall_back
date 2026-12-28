'use strict';
import { readPool } from "../config/db-pool.js";
import { 부분환불합 } from "./cancel.js";

// 본사가 보는 가맹점별 매출(2026-12-28 사장님 요청: 매번 확인을 부탁하지 않고 화면에서 바로).
//   쓰는 곳: 「가맹점 매출」 화면(최상위만). 「가맹점 현황」·본사 대시보드는 예전 집계를 그대로 쓴다 —
//   본사 계정(forspay)이 보던 화면은 바꾸지 않기로 했다(사장님 결정). 그쪽 숫자에는 시험 결제가 들어 있어 여기보다 크다.
//
// 결제액 = 결제가 끝난 주문의 금액(그 뒤 취소된 것도 들어간다)
// 취소액 = 전체취소한 주문의 금액 + 부분취소로 돌려준 현금
// 실제 매출 = 결제액 − 취소액
// 날짜는 모두 **주문한 날** 기준이다. 취소도 취소한 날이 아니라 주문한 날에서 뺀다(정산과 같은 기준).
//
// 매출에 넣지 않는 것 — 우리 DB 에는 「결제완료」로 남아 있지만 실제로 돈이 들어온 적이 없다.
//   · 운영용 포스페이 키가 없는 몰의 주문(시험 몰, 시험용 키를 쓰는 몰)
//   · 운영용 키로 바꾸기 전에 시험용 키로 결제한 주문
// 뺀 것은 excluded 로 따로 돌려준다 — 화면이 「무엇을 얼마나 뺐는지」 보여 준다.

// 시험용 키로 결제하다가 운영용 키로 바꾼 몰과 바꾼 날. 그 전 주문은 매출이 아니다.
//   포스몰(99): 2026-10-20. 그 전 결제완료 258건은 포스페이 거래조회에 없다(2026-12-28 한 건씩 대조).
// ⚠ 시험용 키로 결제완료된 주문이 있는 몰을 운영용 키로 바꾸면 여기에 날짜를 적어야 한다.
export const 운영키시작 = { 99: '2026-10-20' };

const 날짜꼴 = /^\d{4}-\d{2}-\d{2}$/;
const 날짜 = (v) => (날짜꼴.test(String(v ?? '')) ? String(v) : '');
const 수 = (v) => Number(v) || 0;

// 결제가 끝난 주문. 결제완료(5) 이후 단계이거나, 취소요청(1)이라도 PG 승인번호가 있으면 결제는 된 것이다.
const 결제됨식 = (t = 't') => `${t}.is_delete=0 AND ${t}.is_cancel=0 AND (${t}.trx_status>=5 OR (${t}.trx_status>=1 AND IFNULL(${t}.trx_id,'')<>''))`;

const 빈값 = () => ({ paid_count: 0, paid: 0, cancel_count: 0, partial_count: 0, cancel: 0, count: 0, sales: 0 });
const 더하기 = (곳, r) => {
    for (const k of ['paid_count', 'paid', 'cancel_count', 'partial_count', 'cancel']) 곳[k] += 수(r[k]);
    곳.count = 곳.paid_count - 곳.cancel_count;
    곳.sales = 곳.paid - 곳.cancel;
};

// { master_id, s_dt?, e_dt? } →
//   { merchants: [{ id, name, dns, logo_img, created_at, is_delete, is_live, …합계, months: [{ ym, …합계 }] }], months, summary, excluded }
export const 가맹점매출 = async ({ master_id, s_dt = '', e_dt = '' }) => {
    const [몰들] = await readPool.query(
        `SELECT id, name, dns, logo_img, created_at, is_delete FROM brands WHERE parent_id=?`, [master_id]);
    const 결과 = { merchants: [], months: [], summary: 빈값(), excluded: [] };
    if (!몰들.length) return 결과;
    const ids = 몰들.map((b) => Number(b.id));
    const [키들] = await readPool.query(`SELECT brand_id, pay_key FROM payment_modules WHERE trx_type=41 AND brand_id IN (?)`, [ids]);
    const 운영몰 = new Set(키들.filter((k) => /^fp_live_/.test(String(k.pay_key ?? ''))).map((k) => Number(k.brand_id)));

    const 시작 = 날짜(s_dt), 끝 = 날짜(e_dt);
    const 기간 = `${시작 ? ' AND t.created_at >= ?' : ''}${끝 ? ' AND t.created_at <= ?' : ''}`;
    const 기간값 = [...(시작 ? [`${시작} 00:00:00`] : []), ...(끝 ? [`${끝} 23:59:59`] : [])];
    const 바꾼몰 = Object.entries(운영키시작);
    const 시험때식 = 바꾼몰.length ? `CASE t.brand_id ${바꾼몰.map(() => 'WHEN ? THEN t.created_at < ?').join(' ')} ELSE 0 END` : '0';
    const 시험때값 = 바꾼몰.flatMap(([id, d]) => [Number(id), `${d} 00:00:00`]);

    const [묶음] = await readPool.query(
        `SELECT t.brand_id, DATE_FORMAT(t.created_at, '%Y-%m') AS ym, ${시험때식} AS early,
                COUNT(*) AS paid_count, SUM(t.amount) AS paid,
                SUM(t.is_cancel_trans=1) AS cancel_count, SUM(IF(t.is_cancel_trans=1, t.amount, 0)) AS cancel
           FROM transactions t WHERE t.brand_id IN (?) AND ${결제됨식()}${기간}
          GROUP BY t.brand_id, ym, early`, [...시험때값, ids, ...기간값]);
    // 부분취소 — 주문은 살아 있고 금액(amount)도 그대로라 따로 뺀다. 실패하면 잘못된 금액을 내지 않고 오류로 끝낸다.
    const [부분주문] = await readPool.query(
        `SELECT t.id, t.brand_id, DATE_FORMAT(t.created_at, '%Y-%m') AS ym, ${시험때식} AS early
           FROM transactions t WHERE t.brand_id IN (?) AND ${결제됨식()} AND t.is_cancel_trans=0${기간}
            AND EXISTS (SELECT 1 FROM transaction_cancels tc WHERE tc.trans_id=t.id)`, [...시험때값, ids, ...기간값]);
    const 환불 = await 부분환불합(부분주문.map((r) => r.id));
    const 줄들 = [
        ...묶음,
        ...부분주문.map((r) => ({ brand_id: r.brand_id, ym: r.ym, early: r.early, partial_count: 1, cancel: 환불[r.id]?.cash ?? 0 })),
    ];

    const 월합 = new Map();
    for (const b of 몰들) {
        const id = Number(b.id), 운영 = 운영몰.has(id);
        const 몰 = { ...b, id, is_live: 운영, ...빈값(), months: [] };
        const 뺀것 = 빈값(), 달 = new Map();
        for (const r of 줄들) {
            if (Number(r.brand_id) !== id) continue;
            if (!운영 || 수(r.early) === 1) { 더하기(뺀것, r); continue; }
            if (!달.has(r.ym)) 달.set(r.ym, 빈값());
            if (!월합.has(r.ym)) 월합.set(r.ym, 빈값());
            for (const 곳 of [몰, 달.get(r.ym), 월합.get(r.ym), 결과.summary]) 더하기(곳, r);
        }
        몰.months = [...달].map(([ym, v]) => ({ ym, ...v })).sort((a, c) => (a.ym < c.ym ? 1 : -1));
        if (뺀것.count > 0) {
            결과.excluded.push({ id, name: b.name, reason: 운영 ? 'before_live' : 'not_live', live_from: 운영 ? 운영키시작[id] ?? null : null, count: 뺀것.count, amount: 뺀것.sales });
        }
        // 문 닫은 몰도 매출이 있었으면 남긴다(지난 매출 합계가 줄지 않게)
        if (Number(b.is_delete) !== 1 || 몰.paid_count > 0) 결과.merchants.push(몰);
    }
    결과.merchants.sort((a, b) => b.sales - a.sales || b.paid - a.paid || String(a.name).localeCompare(String(b.name), 'ko'));
    결과.months = [...월합].map(([ym, v]) => ({ ym, ...v })).sort((a, c) => (a.ym < c.ym ? 1 : -1));
    return 결과;
};
