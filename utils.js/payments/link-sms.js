'use strict';
// 결제 링크 문자(2026-12-23) — 관리자 「결제 링크 보내기」에서 적은 손님 번호로 결제 링크를 보낸다. 번호를 비우면 부르지 않는다.
//
// 보내는 곳: 보내자(bonaeja) 문자 API, 우리 플랫폼 계정 하나(새 주문 알림과 같은 계정·발신번호, .env BONAEJA_ALIM_*).
//
// 지키는 것
//   · 문자가 안 가도 링크는 그대로다. 여기서 나는 오류는 전부 결과값으로 돌려주고, 화면에는 QR·링크 복사가 늘 있다.
//   · 우리 번호로 엉뚱한 주소가 나가지 않게 한다. 링크는 방금 서버가 만든 것만 넣고, 결제 내용의 인터넷 주소는 부르는 쪽(pay_link.controller)이 막는다.
//   · 같은 사람에게 계속 보내지 못하게 링크마다, 그 몰의 번호마다 횟수를 센다(pay_link_sms). 번호는 해시로만 남긴다.
//   · code 100 은 「보내자가 받았다」까지다. 실제로 도착했는지는 알려 주지 않는다 — 화면도 「도착」이라고 하지 않는다.
import axios from 'axios';
import 'dotenv/config';
import { readPool, writePool } from '../../config/db-pool.js';
import { hasColumn } from '../query-util.js';
import { blindIndex } from '../crypto-util.js';
import { 휴대폰정리, 휴대폰인가 } from '../order-alert.js';
import { 문자실패알림예약 } from '../sms-balance.js';
import { 손님아이피 } from '../util.js';
import logger from '../winston/index.js';

const 기다림 = 5000;   // 링크 만들기 응답 안에서 보낸다 — 보내자가 늦으면 여기서 끊고 화면에 링크부터 준다
// 24시간 기준. 몰마다 따로 센다 — 다른 몰에서 받은 문자는 더하지 않는다.
// 몰 전체 한도와 접속 주소(IP) 한도는 두지 않는다(2026-12-28): 주문이 많은 몰이나 같은 접속 주소를 쓰는 손님들이 막히면 안 된다.
export const 문자한도 = { 링크: 100, 번호: 100 };
const 다시보내기간격 = 20;   // 초. 같은 링크를 같은 번호로 — 단추를 두 번 눌러도 한 통만

// 문자를 보낼 수 있는 설정인가. LINK_SMS=off 로 끄면 링크는 만들어지고 문자만 나가지 않는다.
export const 문자설정됨 = () => String(process.env.LINK_SMS ?? '').trim().toLowerCase() !== 'off'
    && ['BONAEJA_URL', 'BONAEJA_ALIM_API_KEY', 'BONAEJA_ALIM_USER_ID', 'BONAEJA_ALIM_SENDER'].every((k) => String(process.env[k] ?? '').trim());

// ── 글 ──────────────────────────────────────────────────────────────────────
// 문자망에서 깨지는 그림글자와 줄바꿈을 뺀다
export const 다듬기 = (v, 최대) => {
    const s = String(v ?? '').replace(/[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\uFE0F\u200B-\u200D]/gu, '').replace(/\s+/g, ' ').trim();
    const 글자 = [...s];
    return 글자.length > 최대 ? `${글자.slice(0, 최대 - 1).join('')}…` : s;
};
export const 기한글 = (remain_sec) => {
    const d = new Date(Date.now() + (Number(remain_sec) || 0) * 1000 + 9 * 60 * 60 * 1000);   // 한국 시각
    return `${d.getUTCMonth() + 1}월 ${d.getUTCDate()}일 ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}까지`;
};
export const 링크문자글 = ({ 몰, 상품, amount, remain_sec, url, 문의 }) => [
    `${다듬기(몰, 30) || '쇼핑몰'}에서 보내는 결제 링크입니다.`,
    '',
    ...(상품 ? [`상품: ${상품}`] : []),
    `금액: ${Math.round(Number(amount) || 0).toLocaleString('ko-KR')}원`,
    `결제 기한: ${기한글(remain_sec)}`,
    '',
    '아래 주소를 눌러 결제해 주세요.',
    url,
    '',
    '주문하거나 결제를 부탁받은 적이 없으면 이 문자를 무시해 주세요.',
    ...(문의 ? [`문의: ${문의}`] : []),
].join('\n');

// ── 횟수 ─────────────────────────────────────────────────────────────────────
// 먼저 한 줄 적고 나서 센다. 동시에 여러 번 눌러도 서로의 줄이 보여 한도를 넘지 않는다.
const 자리잡기 = async ({ brand_id, pay_ord, issue, phone_key, ip_key }) => {
    const [넣음] = await writePool.query(
        `INSERT INTO pay_link_sms (brand_id, pay_ord, issue, phone_key, ip_key) VALUES (?,?,?,?,?)`, [brand_id, pay_ord, issue, phone_key, ip_key]);
    const id = 넣음.insertId;
    const [[n]] = await writePool.query(
        `SELECT SUM(pay_ord=?) AS 링크, SUM(phone_key=?) AS 번호,
                SUM(pay_ord=? AND issue=? AND phone_key=? AND result<>'failed' AND created_at > NOW() - INTERVAL ? SECOND) AS 방금
           FROM pay_link_sms WHERE brand_id=? AND created_at > NOW() - INTERVAL 1 DAY AND result<>'limited' AND id<=?`,
        [pay_ord, phone_key, pay_ord, issue, phone_key, 다시보내기간격, brand_id, id]);
    const 넘음 = Object.keys(문자한도).find((k) => Number(n?.[k]) > 문자한도[k]);
    const 방금 = Number(n?.방금) > 1;
    if (!넘음 && !방금) return { id };
    await writePool.query(`UPDATE pay_link_sms SET result='limited' WHERE id=?`, [id]);
    if (넘음) logger.info(`[링크문자] 횟수 제한(${넘음}) brand_id=${brand_id} pay_ord=${pay_ord}`);
    return { 막힘: 넘음 ? 'limited' : 'too_soon' };
};

// ── 보내기 ───────────────────────────────────────────────────────────────────
// 반환 result: sent · failed · unknown(답이 없어 갔는지 모름) · limited · too_soon · bad_phone · off
export const 링크문자보내기 = async ({ req, brand_id, pay_ord, issue, url, amount, remain_sec, phone, 상품 }) => {
    if (!문자설정됨()) return 'off';
    if (!휴대폰인가(phone)) return 'bad_phone';
    let id = null;
    try {
        if (!(await hasColumn('pay_link_sms', 'pay_ord'))) return 'off';
        const 자리 = await 자리잡기({ brand_id, pay_ord, issue, phone_key: blindIndex(휴대폰정리(phone)), ip_key: blindIndex(손님아이피(req)) });
        if (자리.막힘) return 자리.막힘;
        id = 자리.id;
        const [[brand]] = await readPool.query(`SELECT name, phone_num FROM brands WHERE id=?`, [brand_id]);
        const 몰 = 다듬기(brand?.name, 30) || '쇼핑몰';
        const msg = 링크문자글({ 몰, 상품: 다듬기(상품, 100), amount, remain_sec, url,
            문의: /^[0-9-]{8,14}$/.test(String(brand?.phone_num ?? '').trim()) ? String(brand.phone_num).trim() : '' });
        const { data } = await axios.post(`${String(process.env.BONAEJA_URL).replace(/\/+$/, '')}/api/msg/v1/send`, new URLSearchParams({
            api_key: process.env.BONAEJA_ALIM_API_KEY, user_id: process.env.BONAEJA_ALIM_USER_ID, sender: process.env.BONAEJA_ALIM_SENDER,
            receiver: 휴대폰정리(phone), msg, title: `[${[...몰].slice(0, 12).join('')}] 결제 링크`, msg_type: 'lms',
        }), { timeout: 기다림 });
        const 됨 = Number(data?.code) === 100;
        if (!됨) {
            logger.error(`[링크문자] 보내자가 거절 brand_id=${brand_id} pay_ord=${pay_ord} code=${data?.code} ${가리기(data?.message)}`);
            문자실패알림예약({ 어디: '링크결제 문자', code: data?.code, message: data?.message }); // 본사에 메일(하루 한 번)
        }
        return await 결과적기(id, 됨 ? 'sent' : 'failed', data?.code);
    } catch (e) {
        // 답을 기다리다 끊긴 것은 이미 보내졌을 수 있다 — 「못 보냈다」고 하지 않는다
        const 모름 = !!id && !e?.response && ['ECONNABORTED', 'ETIMEDOUT', 'ECONNRESET'].includes(e?.code);
        logger.error(`[링크문자] 보내기 실패 brand_id=${brand_id} pay_ord=${pay_ord}: ${e?.response?.status ?? ''} ${e?.code ?? ''} ${가리기(e?.sqlMessage || e?.message)}`);
        if (id && !모름 && !e?.sqlMessage) 문자실패알림예약({ 어디: '링크결제 문자', code: e?.response?.status ?? e?.code, message: e?.message });
        return await 결과적기(id, 모름 ? 'unknown' : 'failed', e?.response?.status ?? e?.code);
    }
};
const 가리기 = (v) => String(v ?? '').replace(/[0-9]{7,}/g, '***').slice(0, 200);   // 거절 문구에 받는 번호가 섞여 와도 기록에 남기지 않는다
const 결과적기 = async (id, result, code) => {
    if (id) {
        try { await writePool.query(`UPDATE pay_link_sms SET result=?, code=? WHERE id=?`, [result, code == null ? null : String(code).slice(0, 20), id]); }
        catch (e) { logger.error(`[링크문자] 결과 기록 실패 id=${id}: ${e?.sqlMessage || e?.message || e}`); }
    }
    return result;
};
