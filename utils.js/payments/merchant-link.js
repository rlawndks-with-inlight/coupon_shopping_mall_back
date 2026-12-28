'use strict';
// 관리자 「결제 링크 보내기」(2026-12-28)의 결제 반영과 환불.
//   쇼핑몰 주문이 없는 결제다(전화 주문·예약금·추가 금액). transactions 에 넣지 않고 merchant_pay_links 에만 둔다.
//
//   링크를 만들고, 상태를 묻고, 실패 뒤 이어진 링크를 따라가고, 닫는 일은 forspay-link.js 를 그대로 쓴다.
//   그쪽 기록(forspay_payment_links)과는 pay_ord = MLINK<id> 로 잇는다. 결제됐을 때 무엇을 바꾸는지만 여기서 정한다.
//   보내기·다시 보내기·닫기는 controllers/pay_link.controller.js.
//
//   ⚠ 이 파일은 forspay-link.js 를 가져오지 않는다(그쪽이 이 파일을 가져온다).
import { writePool } from '../../config/db-pool.js';
import { hasColumn } from '../query-util.js';
import { 이름잠금 } from '../cancel.js';
import { 링크결제알림예약 } from '../order-alert.js';
import { getTransaction, getCancelRecords, cancelTransaction } from './forspay.js';
import logger from '../winston/index.js';

export const 가맹점머리 = 'MLINK';
export const 가맹점결제번호 = (id) => `${가맹점머리}${Number(id)}`;
export const 가맹점링크인가 = (pay_ord) => new RegExp(`^${가맹점머리}[0-9]+$`).test(String(pay_ord ?? ''));
const 줄번호 = (pay_ord) => Number(String(pay_ord).slice(가맹점머리.length)) || 0;
// 표가 준비됐는가(마이그레이션 2026-12-28). 아니면 이 기능만 막힌다.
export const 가맹점링크준비됨 = () => hasColumn('merchant_pay_links', 'req_key');

export const 가맹점줄읽기 = async (id, brand_id) =>
    (await writePool.query(`SELECT * FROM merchant_pay_links WHERE id=? AND brand_id=? AND made=1`, [Number(id) || 0, Number(brand_id) || 0]))[0][0] ?? null;

const 시각꼴 = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
// 포스페이 오류 응답에는 손님 이름·연락처가 섞여 올 수 있다 — 코드와 짧은 문구만, 긴 숫자는 가려서 남긴다
const 오류짧게 = (e) => `${e?.response?.data?.code ?? e?.response?.status ?? e?.code ?? ''} ${String(e?.sqlMessage || e?.response?.data?.message || e?.message || e).replace(/[0-9]{7,}/g, '***').slice(0, 200)}`;
const 원 = (n) => `${Math.round(Number(n) || 0).toLocaleString('ko-KR')}원`;

// ── 결제 반영 ────────────────────────────────────────────────────────────────
// 링크가 결제됐다. 거래 조회로 확인한 승인만 받아들인다. 어느 길(정기 확인·통지·목록)로 여러 번 와도 한 번만 바뀐다.
//   반환: 반영됐거나 더 할 일이 없으면 true, 다시 해 봐야 하면 false
export const 가맹점결제반영 = async (row, { app_key, txn = null }) => {
    const m = await 가맹점줄읽기(줄번호(row.pay_ord), row.brand_id);
    if (!m) { logger.error(`[결제 링크] 결제됐는데 보낸 기록이 없음 link=${row.link_ord} pay_ord=${row.pay_ord} — 확인 필요`); return false; }
    if (m.paid_at) {
        if (String(m.link_ord) !== String(row.link_ord)) logger.error(`[결제 링크] 한 건이 두 번 결제됨 id=${m.id} 처음=${m.link_ord} 또=${row.link_ord} ${row.amount}원 — 포스페이에서 환불 확인 필요`);
        return true;
    }
    let 승인 = txn;
    if (!승인) {
        try { 승인 = await getTransaction({ app_key, ord_num: row.link_ord, timeout: 8000 }); }
        catch (e) { logger.error(`[결제 링크] 거래 조회 실패 id=${m.id} link=${row.link_ord}: ${e?.response?.status ?? e?.code ?? e?.message}`); return false; }
    }
    if (승인?.status !== 'approved' || String(승인?.ord_num ?? '') !== String(row.link_ord) || Number(승인?.amount) !== Number(m.amount)) {
        logger.error(`[결제 링크] 승인 내용이 맞지 않아 반영하지 않음 id=${m.id} link=${row.link_ord} 상태=${승인?.status} 승인번호표=${승인?.ord_num} 금액=${승인?.amount}/${m.amount}`);
        return false;
    }
    const 결제시각 = 시각꼴.test(String(승인.trx_dttm ?? '')) ? 승인.trx_dttm : null;
    const [r] = await writePool.query(
        `UPDATE merchant_pay_links SET paid_at=COALESCE(?, NOW()), link_ord=?, trx_id=?, appr_num=? WHERE id=? AND paid_at IS NULL`,
        [결제시각, String(row.link_ord), String(승인.trx_id ?? '').slice(0, 100), String(승인.appr_num ?? '').slice(0, 50), m.id]);
    if (Number(r?.affectedRows) > 0) {
        logger.info(`[결제 링크] 결제완료 brand_id=${m.brand_id} id=${m.id} ${m.amount}원`);
        링크결제알림예약({ brand_id: m.brand_id, id: m.id, amount: m.amount });   // 새 주문 알림을 켠 몰이면 문자. 기다리지 않는다
    }
    return true;
};

// ── 환불 ─────────────────────────────────────────────────────────────────────
// 포스페이의 취소 합계에 우리 기록을 맞춘다. 포스페이 화면에서 직접 환불한 금액이 있으면 그만큼 한 줄 남긴다. 조회가 안 되면 던진다.
const 환불맞춤 = async (m, app_key) => {
    const { cancelledTotal } = await getCancelRecords({ app_key, ord_num: m.link_ord });
    const 합계 = Math.min(Number(cancelledTotal) || 0, Number(m.amount)), 우리 = Number(m.refund_amount) || 0;
    if (합계 > 우리) {
        const [r] = await writePool.query(`UPDATE merchant_pay_links SET refund_amount=? WHERE id=? AND refund_amount=?`, [합계, m.id, 우리]);
        if (Number(r?.affectedRows) > 0) {
            // 답을 못 받았던 우리 환불이면 그 줄을 끝난 것으로 고치고, 아니면 밖에서 한 환불로 남긴다
            const [고침] = await writePool.query(
                `UPDATE merchant_pay_link_refunds SET result='done' WHERE pay_link_id=? AND result IN ('unknown','pending') AND amount=? ORDER BY id DESC LIMIT 1`, [m.id, 합계 - 우리]);
            if (!Number(고침?.affectedRows)) {
                await writePool.query(`INSERT INTO merchant_pay_link_refunds (pay_link_id, brand_id, amount, reason, result) VALUES (?,?,?,?, 'outside')`,
                    [m.id, m.brand_id, 합계 - 우리, '포스페이에서 직접 환불']);
            }
        }
    }
    if (합계 > 우리) return { 더있었음: 합계 - 우리, 확인중: false };
    // 답을 못 받았는데 포스페이에도 기록이 없다. 방금 보낸 것이면 늦게 처리될 수 있어 기다리고(또 보내면 두 번 환불된다), 1분이 지났으면 안 된 것으로 본다.
    await writePool.query(`UPDATE merchant_pay_link_refunds SET result='failed' WHERE pay_link_id=? AND result IN ('unknown','pending') AND created_at < NOW() - INTERVAL 1 MINUTE`, [m.id]);
    const [[남은것]] = await writePool.query(`SELECT COUNT(*) AS n FROM merchant_pay_link_refunds WHERE pay_link_id=? AND result IN ('unknown','pending')`, [m.id]);
    return { 더있었음: 0, 확인중: Number(남은것?.n) > 0 };
};

const 잠금이름 = (id) => `shopgo:paylink:${Number(id)}`;
const 환불못확인 = '포스페이에서 환불 내역을 확인하지 못했습니다. 잠시 후 다시 시도해 주세요.';
const 거절글 = (code) => ({ 1001: '포스페이에서 이미 취소된 결제입니다.', 1999: '환불할 수 있는 금액보다 많습니다.' })[code]
    ?? `포스페이가 환불을 처리하지 못했습니다. 잠시 후 다시 시도해 주세요.${code ? ` (코드 ${code})` : ''}`;

// 전액 또는 일부 환불. 반환 { ok, message }. 같은 건은 한 번에 하나만 돈다.
//   답을 못 받으면 「실패」라고 하지 않는다 — 돈이 나갔을 수 있다. 다음에 누를 때 환불맞춤이 먼저 실제 금액을 본다.
export const 가맹점환불 = async ({ id, brand_id, amount, reason, user_id, app_key }) => (await 이름잠금(잠금이름(id), async () => {
    const m = await 가맹점줄읽기(id, brand_id);
    if (!m) return { ok: false, message: '결제 링크를 찾을 수 없습니다.' };
    if (!m.paid_at || !m.link_ord) return { ok: false, message: '아직 결제되지 않은 링크입니다.' };
    let 전 = null;
    try { 전 = await 환불맞춤(m, app_key); }
    catch (e) { logger.error(`[결제 링크] 환불 전 조회 실패 id=${m.id}: ${오류짧게(e)}`); return { ok: false, message: 환불못확인 }; }
    if (전.더있었음) return { ok: false, message: `이미 환불된 ${원(전.더있었음)}이 있어 금액을 맞췄습니다. 남은 금액을 확인하고 다시 눌러 주세요.` };
    if (전.확인중) return { ok: false, message: '앞서 누른 환불을 확인하고 있습니다. 1분쯤 뒤에 다시 눌러 주세요.' };
    const 우리 = Number(m.refund_amount) || 0, 남음 = Number(m.amount) - 우리;
    if (!(amount > 0) || amount > 남음) return { ok: false, message: 남음 > 0 ? `1원부터 ${원(남음)}까지 환불할 수 있습니다.` : '이미 모두 환불한 결제입니다.' };

    const [줄] = await writePool.query(`INSERT INTO merchant_pay_link_refunds (pay_link_id, brand_id, amount, reason, created_by) VALUES (?,?,?,?,?)`,
        [m.id, m.brand_id, amount, reason, user_id]);
    const 마침 = (result, message = null) => writePool.query(`UPDATE merchant_pay_link_refunds SET result=?, message=? WHERE id=?`, [result, message, 줄.insertId]);
    const 됐음 = async () => {
        await writePool.query(`UPDATE merchant_pay_links SET refund_amount=refund_amount+? WHERE id=?`, [amount, m.id]);
        await 마침('done');
        logger.info(`[결제 링크] 환불 brand_id=${m.brand_id} id=${m.id} ${amount}원 user=${user_id}`);
        return { ok: true };
    };
    try {
        await cancelTransaction({ app_key, ord_num: m.link_ord, amount, timeout: 25000 });
    } catch (e) {
        const code = Number(e?.response?.data?.code) || Number(e?.response?.status) || 0;
        logger.error(`[결제 링크] 환불 요청 오류 id=${m.id} ${amount}원: ${오류짧게(e)}`);
        // 끊겼거나 오류여도 돈은 나갔을 수 있다 — 취소 기록을 보고 정한다
        try {
            const { cancelledTotal } = await getCancelRecords({ app_key, ord_num: m.link_ord });
            if (Number(cancelledTotal) >= 우리 + amount) return await 됐음();
        } catch (e2) {
            await 마침('unknown');
            return { ok: false, message: '환불됐는지 확인하지 못했습니다. 잠시 후 다시 눌러 주세요. 이미 환불됐다면 금액을 맞춰 드립니다.' };
        }
        if (!e?.response || Number(e.response.status) >= 500) {   // 답이 없거나 서버 오류였고 아직 기록도 없다. 늦게 처리될 수 있어 실패라고 못 박지 않는다
            await 마침('unknown');
            return { ok: false, message: '환불됐는지 확인하지 못했습니다. 1분쯤 뒤에 다시 눌러 주세요. 이미 환불됐다면 금액을 맞춰 드립니다.' };
        }
        const message = 거절글(code);
        await 마침('failed', 오류짧게(e).slice(0, 250));
        return { ok: false, message };
    }
    return await 됐음();
})) ?? { ok: false, message: '같은 결제를 처리하고 있습니다. 잠시 후 다시 확인해 주세요.' };

// 포스페이 취소 통지 — 포스페이 화면에서 직접 환불한 것을 잡는다. 다 됐으면 true, 다시 보내 달라고 해야 하면 false.
export const 가맹점취소통지 = async (row, { app_key }) => (await 이름잠금(잠금이름(줄번호(row.pay_ord)), async () => {
    const m = await 가맹점줄읽기(줄번호(row.pay_ord), row.brand_id);
    if (!m?.paid_at || String(m.link_ord) !== String(row.link_ord)) return true;   // 우리가 아는 결제가 아니다
    try { await 환불맞춤(m, app_key); return true; }
    catch (e) { logger.error(`[결제 링크] 취소 통지 조회 실패 — 재전송 요청 id=${m.id}: ${오류짧게(e)}`); return false; }
})) ?? false;   // 우리가 환불하는 중이면 조금 뒤 다시 받는다
