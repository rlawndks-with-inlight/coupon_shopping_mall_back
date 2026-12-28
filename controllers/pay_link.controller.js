'use strict';
import { canWriteBrand, checkDns, checkLevel, errText, lowLevelException, response, 서버오류문구 } from "../utils.js/util.js";
import 'dotenv/config';
import logger from "../utils.js/winston/index.js";
import { readPool, writePool } from "../config/db-pool.js";
import { isShopgoMerchant } from "../utils.js/is-shopgo.js";
import { encForSave, decRow, decRows } from "../utils.js/pii.js";
import { 이름잠금 } from "../utils.js/cancel.js";
import { 휴대폰정리, 휴대폰인가 } from "../utils.js/order-alert.js";
import { 링크만들기, 링크상태, 열린링크닫기 } from "../utils.js/payments/forspay-link.js";
import { 가맹점머리, 가맹점결제번호, 가맹점링크준비됨, 가맹점줄읽기, 가맹점환불 } from "../utils.js/payments/merchant-link.js";
import { 링크문자보내기, 다듬기 } from "../utils.js/payments/link-sms.js";
import { 링크메일보내기, 메일주소인가 } from "../utils.js/payments/link-mail.js";
import { getForspayCreds } from "./pay.controller.js";

// 링크결제(2026-12-28 사장님) — 가맹점 관리자가 금액을 적어 결제 링크를 만든다. 쇼핑몰 주문이 없는 결제다.
//   보내는 방법은 셋 중 하나(by): sms 문자 · mail 메일 · link 링크만 띄우기.
//   화면: 프론트 src/pages/manager/orders/pay-links.js. 결제 반영·환불: utils.js/payments/merchant-link.js.
//   권한: 관리자(레벨 40 이상)가 자기 몰만. 샵고 가맹점이고, 결제모듈에서 링크결제를 끄지 않은 몰만. 메뉴는 결제키에 권한이 있을 때 저절로 생긴다(forspay-allowed.js 결제링크설정).
//   링크 주소는 만든 응답에만 싣는다. 저장하지 않고 로그에도 남기지 않는다 — 가진 사람은 누구나 결제할 수 있다.

const 기한들 = [30, 60, 180, 1440, 4320, 10080];   // 분. 화면의 「결제 기한」과 같다. 포스페이 한도 5분~7일
const 금액최대 = 1000000000;                        // 포스페이 한도
const 메모최대 = 1000;
const 목록확인최대 = 5;                             // 목록을 한 번 볼 때 포스페이에 상태를 물어볼 링크 수
// 결제 내용은 손님에게 우리 발신번호로 나간다. 다른 주소를 끼워 보내지 못하게 한다.
const 주소꼴 = /https?:|www\.|[a-z0-9-]+\.(com|net|org|kr|me|ly|io|gl|cc|xyz|shop|link|site|info|biz|top|app)\b/i;

const 내몰 = async (req, res) => {
    const decode_user = checkLevel(req.cookies.token, 40, res);
    const brand_id = Number(checkDns(req.cookies.dns)?.id) || 0;
    if (!decode_user || !(brand_id > 0) || !canWriteBrand(decode_user, brand_id)) {
        await lowLevelException(req, res);
        return null;
    }
    const [[brand]] = await readPool.query(`SELECT id, name, dns, parent_id FROM brands WHERE id=? AND is_delete=0`, [brand_id]);
    const creds = isShopgoMerchant(brand) ? await getForspayCreds(brand_id) : null;
    if (!creds?.link_on || !creds.app_key || !(await 가맹점링크준비됨())) {
        await response(req, res, -100, '이 쇼핑몰은 아직 링크결제를 쓸 수 없습니다. 본사(SHOPGO)에 문의해 주세요.', false);
        return null;
    }
    return { brand, brand_id, user_id: Number(decode_user.id) || null, app_key: creds.app_key };
};
const 실패 = (req, res, err) => {
    logger.error(errText(err));
    return response(req, res, -200, 서버오류문구(err), false);
};
const 거절 = (req, res, message) => response(req, res, -100, message, false);

// 지금 상태. 목록·건수·거르기가 같은 식을 쓴다. l 은 그 건의 마지막 링크(결제에 실패하면 포스페이가 이어서 하나 더 만든다).
//   opened 에는 「결제에 한 번 실패해 다시 하는 중」도 넣는다 — 손님이 결제 화면에 있다.
const 상태식 = `CASE
    WHEN m.paid_at IS NOT NULL THEN IF(m.refund_amount >= m.amount, 'refunded', IF(m.refund_amount > 0, 'partial', 'paid'))
    WHEN l.id IS NULL THEN 'closed'
    WHEN l.status='paid' THEN 'checking'
    WHEN l.status IN ('created','sent','opened') AND l.expires_at > NOW() THEN IF(l.status='opened' OR l.parent_link_id IS NOT NULL, 'opened', 'waiting')
    WHEN l.status='cancelled' AND l.cancel_reason='payment_failed' THEN IF(l.attempt_no < 3 AND l.closed_at > NOW() - INTERVAL 3 MINUTE, 'opened', 'failed')
    WHEN l.status='cancelled' THEN 'closed'
    ELSE 'expired' END`;
const 표 = `FROM merchant_pay_links m
    LEFT JOIN forspay_payment_links l ON l.id = (SELECT MAX(x.id) FROM forspay_payment_links x WHERE x.pay_ord = CONCAT('${가맹점머리}', m.id))
    WHERE m.brand_id=? AND m.made=1`;
const 묶음 = {
    open: ['waiting', 'opened', 'checking'],
    paid: ['paid', 'partial'],
    ended: ['expired', 'closed', 'failed'],
    refund: ['partial', 'refunded'],
};
const 날짜 = (칸, 이름 = 칸.split('.').pop()) => `DATE_FORMAT(${칸}, '%Y-%m-%d %H:%i:%s') AS ${이름}`;

// 보낼 내용 확인. 반환 { 값 } 또는 { 오류 }
// 고른 방법의 연락처만 받는다. 방법을 골랐는데 연락처가 비었으면 「링크만」으로 넘어가지 않고 되묻는다 — 보낸 줄 알게 된다.
const 보낼곳 = (b = {}) => {
    const phone = 휴대폰정리(b.phone), email = String(b.email ?? '').trim();
    const by = ['sms', 'mail', 'link'].includes(b.by) ? b.by : phone ? 'sms' : email ? 'mail' : 'link';
    if (by === 'sms') return 휴대폰인가(phone) ? { phone, email: '' } : { 오류: '휴대폰 번호를 정확히 입력해 주세요.' };
    if (by === 'mail') return 메일주소인가(email) ? { phone: '', email } : { 오류: '메일 주소를 정확히 입력해 주세요.' };
    return { phone: '', email: '' };
};
const 내용확인 = (b = {}) => {
    const amount = Number(b.amount);
    if (!Number.isInteger(amount) || amount < 1) return { 오류: '금액을 입력해 주세요.' };
    if (amount > 금액최대) return { 오류: '한 번에 10억 원까지 보낼 수 있습니다.' };
    const item_name = 다듬기(b.item_name, 100);
    if (!item_name) return { 오류: '무엇을 위한 결제인지 입력해 주세요.' };
    if (주소꼴.test(item_name)) return { 오류: '결제 내용에는 인터넷 주소를 넣을 수 없습니다.' };
    const { phone, email, 오류 } = 보낼곳(b);
    if (오류) return { 오류 };
    const memo = 메모글(b.memo);
    if (memo.length > 메모최대) return { 오류: 메모김 };
    return { 값: { amount, item_name, buyer_name: 다듬기(b.buyer_name, 50), phone, email, memo, minutes: 기한들.includes(Number(b.minutes)) ? Number(b.minutes) : 1440 } };
};
// 가맹점만 보는 메모(배송지 등). 줄바꿈은 살린다. 손님 문자·메일·포스페이로는 보내지 않는다.
const 메모글 = (v) => String(v ?? '').replace(/\r\n?/g, '\n').trim();
const 메모김 = `메모는 ${메모최대.toLocaleString('ko-KR')}자까지 적을 수 있습니다.`;
const 요청번호 = (v) => (/^[A-Za-z0-9-]{8,40}$/.test(String(v ?? '')) ? String(v) : null);

// 링크를 만들고, 고른 방법이 문자·메일이면 보낸다. 반환 { ok, data } 또는 { ok: false, message }
const 만들고보내기 = async ({ req, 몰, 값, req_key, root_id = null }) => {
    const { brand_id, app_key, user_id } = 몰;
    const 저장 = encForSave('merchant_pay_links', { buyer_name: 값.buyer_name || null, phone: 값.phone || null, email: 값.email || null, memo: 값.memo || null });
    const [넣음] = await writePool.query(
        `INSERT IGNORE INTO merchant_pay_links (brand_id, req_key, root_id, amount, item_name, buyer_name, phone, email, memo, minutes, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        [brand_id, req_key, root_id, 값.amount, 값.item_name, 저장.buyer_name, 저장.phone, 저장.email, 저장.memo, 값.minutes, user_id]);
    if (!넣음?.affectedRows) return { ok: false, message: '이미 처리한 요청입니다. 아래 목록을 확인해 주세요.' };
    const id = 넣음.insertId, pay_ord = 가맹점결제번호(id);
    let 링크 = null;
    try {
        링크 = await 링크만들기({ app_key, brand_id, pay_ord, amount: 값.amount, item_name: 값.item_name, buyer_name: 값.buyer_name, expires_minutes: 값.minutes });
        await writePool.query(`UPDATE merchant_pay_links SET made=1 WHERE id=?`, [id]);
    } catch (e) {
        // 951 = 키에 결제링크 권한이 없음 · 1000 = 포스페이에서 링크결제가 꺼져 있음
        const code = Number(e?.response?.data?.code) || 0;
        logger.error(`[결제 링크] 만들기 실패 brand_id=${brand_id} id=${id} ${값.amount}원 ${errText(e)}`);
        // 링크까지 만들어진 뒤 우리 쪽 저장에서 막혔으면 닫고 끝낸다. 주소를 아무도 모르므로 닫지 못해도 결제될 일은 없다
        if (링크) { try { await 열린링크닫기({ ord_num: pay_ord, brand_id }, { app_key }); } catch (e2) { logger.error(`[결제 링크] 만들다 만 링크 닫기 실패 id=${id} ${errText(e2)}`); } }
        await writePool.query(`DELETE FROM merchant_pay_links WHERE id=? AND made=0`, [id]);
        return { ok: false, message: [951, 1000].includes(code) ? '포스페이에서 링크결제가 열려 있지 않습니다. 본사(SHOPGO)에 문의해 주세요.' : '결제 링크를 만들지 못했습니다. 잠시 후 다시 시도해 주세요.' };
    }
    // 여기부터는 링크가 살아 있다. 문자·메일이 안 가도 주소는 화면에 준다.
    let sms = null, mail = null;
    const 보낼것 = { brand_id, pay_ord, url: 링크.url, amount: 값.amount, remain_sec: 링크.remain_sec, 상품: 값.item_name };
    if (값.phone) sms = await 링크문자보내기({ ...보낼것, req, issue: 1, phone: 값.phone });
    if (값.email) mail = await 링크메일보내기({ ...보낼것, email: 값.email });
    if (sms || mail) {
        try { await writePool.query(`UPDATE merchant_pay_links SET sms=?, mail=? WHERE id=?`, [sms, mail, id]); }
        catch (e) { logger.error(`[결제 링크] 보낸 결과 기록 실패 id=${id}: ${errText(e)}`); }
    }
    logger.info(`[결제 링크] 만듦 brand_id=${brand_id} id=${id} ${값.amount}원 기한=${값.minutes}분 문자=${sms ?? '-'} 메일=${mail ?? '-'} user=${user_id}${root_id ? ` 다시보냄=${root_id}` : ''}`);
    return { ok: true, data: { id, url: 링크.url, sms, mail, phone: 값.phone, email: 값.email, amount: 값.amount, item_name: 값.item_name } };
};

const payLinkCtrl = {
    // 보낸 목록 + 상태별 건수 + 이번 달 합계
    list: async (req, res, next) => {
        try {
            const 몰 = await 내몰(req, res);
            if (!몰) return;
            const { brand_id, app_key } = 몰;
            const page = Math.max(1, parseInt(req.query?.page) || 1);
            const page_size = Math.min(50, Math.max(1, parseInt(req.query?.page_size) || 10));
            const 고른것 = 묶음[req.query?.status] ?? null;
            const [[건수줄], [[이번달]], [줄들]] = await Promise.all([
                writePool.query(`SELECT s, COUNT(*) AS n FROM (SELECT ${상태식} AS s ${표}) t GROUP BY s`, [brand_id]),
                writePool.query(
                    `SELECT COUNT(*) AS n, IFNULL(SUM(amount - refund_amount), 0) AS 금액 FROM merchant_pay_links
                      WHERE brand_id=? AND made=1 AND paid_at >= DATE_FORMAT(NOW(), '%Y-%m-01') AND refund_amount < amount`, [brand_id]),
                // 다시 보낸 것이 있는 줄(superseded)에서는 또 보내지 않는다 — 링크 두 개가 살아 있으면 두 번 결제될 수 있다
                writePool.query(
                    `SELECT * FROM (
                       SELECT m.id, m.item_name, m.amount, m.buyer_name, m.phone, m.email, m.memo, m.sms, m.mail, m.refund_amount, m.appr_num,
                              ${날짜('m.created_at')}, ${날짜('m.paid_at')}, ${날짜('l.expires_at')}, ${상태식} AS status,
                              EXISTS (SELECT 1 FROM merchant_pay_links n WHERE n.root_id=COALESCE(m.root_id, m.id) AND n.id>m.id AND n.made=1) AS superseded
                       ${표}) t ${고른것 ? 'WHERE status IN (?)' : ''} ORDER BY id DESC LIMIT ? OFFSET ?`,
                    [brand_id, ...(고른것 ? [고른것] : []), page_size, (page - 1) * page_size]),
            ]);
            const 수 = Object.fromEntries(건수줄.map((r) => [r.s, Number(r.n) || 0]));
            const 합 = (상태들) => 상태들.reduce((a, s) => a + (수[s] || 0), 0);
            const counts = { all: 합(Object.keys(수)), ...Object.fromEntries(Object.entries(묶음).map(([k, v]) => [k, 합(v)])) };
            const 환불 = 줄들.some((r) => Number(r.refund_amount) > 0)
                ? (await writePool.query(
                    `SELECT pay_link_id, amount, reason, result, ${날짜('created_at')} FROM merchant_pay_link_refunds
                      WHERE brand_id=? AND pay_link_id IN (?) AND result IN ('done','outside') ORDER BY id ASC`, [brand_id, 줄들.map((r) => r.id)]))[0] : [];
            const content = decRows('merchant_pay_links', 줄들).map((r) => ({
                ...r, superseded: Number(r.superseded) === 1,
                refunds: 환불.filter((x) => x.pay_link_id === r.id).map(({ pay_link_id, ...x }) => x),
            }));
            await response(req, res, 100, "success", {
                content, total: counts[고른것 ? req.query.status : 'all'], page, page_size, counts,
                month: { count: Number(이번달?.n) || 0, amount: Number(이번달?.금액) || 0 },
            });
            // 답을 보낸 뒤에 열려 있는 링크를 확인해 둔다(얼마나 자주 물을지는 forspay-link.js 물을차례). 화면이 곧 다시 읽을 때 바뀐 상태가 보인다
            for (const r of 줄들.filter((x) => 묶음.open.includes(x.status)).slice(0, 목록확인최대)) {
                try { await 링크상태({ ord_num: 가맹점결제번호(r.id), brand_id }, { app_key }); }
                catch (e) { logger.error(`[결제 링크] 목록 확인 실패 id=${r.id}: ${errText(e)}`); }
            }
            return;
        } catch (err) {
            if (res.headersSent) { logger.error(errText(err)); return; }
            return 실패(req, res, err);
        }
    },

    // 보내기(문자·메일·링크만)
    create: async (req, res, next) => {
        try {
            const 몰 = await 내몰(req, res);
            if (!몰) return;
            const { 값, 오류 } = 내용확인(req.body);
            if (오류) return 거절(req, res, 오류);
            const req_key = 요청번호(req.body?.req_key);
            if (!req_key) return 거절(req, res, '화면을 새로고침한 뒤 다시 시도해 주세요.');
            const r = await 만들고보내기({ req, 몰, 값, req_key });
            return r.ok ? response(req, res, 100, "success", r.data) : 거절(req, res, r.message);
        } catch (err) {
            return 실패(req, res, err);
        }
    },

    // 다시 보내기 — 앞 링크를 닫고 같은 내용으로 새 링크를 만든다. 닫지 못하면 만들지 않는다.
    resend: async (req, res, next) => {
        try {
            const 몰 = await 내몰(req, res);
            if (!몰) return;
            const { brand_id, app_key } = 몰;
            const m = decRow('merchant_pay_links', await 가맹점줄읽기(req.params.id, brand_id));
            if (!m) return 거절(req, res, '결제 링크를 찾을 수 없습니다.');
            const { phone, email, 오류 } = 보낼곳(req.body);
            const req_key = 요청번호(req.body?.req_key);
            if (오류) return 거절(req, res, 오류);
            if (!req_key) return 거절(req, res, '화면을 새로고침한 뒤 다시 시도해 주세요.');
            const root_id = Number(m.root_id) || m.id;
            const r = await 이름잠금(`shopgo:paylink:${root_id}`, async () => {
                const [[뒤]] = await writePool.query(`SELECT id FROM merchant_pay_links WHERE root_id=? AND id>? AND made=1 LIMIT 1`, [root_id, m.id]);
                if (뒤) return { ok: false, message: '이미 다시 보낸 링크입니다. 목록에서 새로 보낸 줄을 이용해 주세요.' };
                if ((await 가맹점줄읽기(m.id, brand_id))?.paid_at) return { ok: false, message: '이미 결제된 링크입니다.' };
                const 닫음 = await 열린링크닫기({ ord_num: 가맹점결제번호(m.id), brand_id }, { app_key });
                if (닫음.paid) return { ok: false, message: '방금 결제된 링크입니다. 목록을 확인해 주세요.' };
                if (!닫음.ok) return 닫음;
                return await 만들고보내기({ req, 몰, req_key, root_id,
                    값: { amount: m.amount, item_name: m.item_name, buyer_name: m.buyer_name || '', phone, email, memo: m.memo || '', minutes: 기한들.includes(Number(req.body?.minutes)) ? Number(req.body.minutes) : 1440 } });
            }) ?? { ok: false, message: '같은 링크를 처리하고 있습니다. 잠시 후 다시 확인해 주세요.' };
            return r.ok ? response(req, res, 100, "success", r.data) : 거절(req, res, r.message);
        } catch (err) {
            return 실패(req, res, err);
        }
    },

    // 메모 고치기 — 가맹점만 본다. 결제·환불 뒤에도 고칠 수 있다(배송지를 나중에 받는 경우)
    memo: async (req, res, next) => {
        try {
            const 몰 = await 내몰(req, res);
            if (!몰) return;
            const m = await 가맹점줄읽기(req.params.id, 몰.brand_id);
            if (!m) return 거절(req, res, '결제 링크를 찾을 수 없습니다.');
            const memo = 메모글(req.body?.memo);
            if (memo.length > 메모최대) return 거절(req, res, 메모김);
            await writePool.query(`UPDATE merchant_pay_links SET memo=? WHERE id=? AND brand_id=?`, [encForSave('merchant_pay_links', { memo: memo || null }).memo, m.id, 몰.brand_id]);
            return response(req, res, 100, "success", {});
        } catch (err) {
            return 실패(req, res, err);
        }
    },

    // 링크 닫기
    close: async (req, res, next) => {
        try {
            const 몰 = await 내몰(req, res);
            if (!몰) return;
            const m = await 가맹점줄읽기(req.params.id, 몰.brand_id);
            if (!m) return 거절(req, res, '결제 링크를 찾을 수 없습니다.');
            const r = await 이름잠금(`shopgo:paylink:${Number(m.root_id) || m.id}`, async () => {
                if ((await 가맹점줄읽기(m.id, 몰.brand_id))?.paid_at) return { paid: true };
                return await 열린링크닫기({ ord_num: 가맹점결제번호(m.id), brand_id: 몰.brand_id }, { app_key: 몰.app_key });
            }) ?? { ok: false, message: '같은 링크를 처리하고 있습니다. 잠시 후 다시 확인해 주세요.' };
            if (r.paid) return 거절(req, res, '이미 결제된 링크입니다. 돌려주려면 「환불」을 눌러 주세요.');
            return r.ok ? response(req, res, 100, "success", {}) : 거절(req, res, r.message);
        } catch (err) {
            return 실패(req, res, err);
        }
    },

    // 환불(전액·일부)
    refund: async (req, res, next) => {
        try {
            const 몰 = await 내몰(req, res);
            if (!몰) return;
            const amount = Number(req.body?.amount);
            if (!Number.isInteger(amount) || amount < 1) return 거절(req, res, '환불할 금액을 입력해 주세요.');
            const r = await 가맹점환불({ id: req.params.id, brand_id: 몰.brand_id, amount, reason: 다듬기(req.body?.reason, 100), user_id: 몰.user_id, app_key: 몰.app_key });
            return r.ok ? response(req, res, 100, "success", {}) : 거절(req, res, r.message);
        } catch (err) {
            return 실패(req, res, err);
        }
    },
};

export default payLinkCtrl;
