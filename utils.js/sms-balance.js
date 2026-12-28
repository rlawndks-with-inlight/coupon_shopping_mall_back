'use strict';
import axios from 'axios';
import 'dotenv/config';
import { writePool } from '../config/db-pool.js';
import { sendMail } from './mail.js';
import logger from './winston/index.js';

// 문자 잔액 알림(2026-12-28) — 새 주문 알림·링크결제 문자가 나가는 보내자 계정(.env BONAEJA_ALIM_*)의 예치금을 지켜본다.
//   바닥나면 문자만 조용히 안 나가고 아무도 모른다. 그래서 본사에 메일로 알린다(문자로 알리면 잔액이 없을 때 못 간다).
//
//   ① 한 시간마다 잔액을 본다(schedules/index.js). 5만 원 아래로 내려가면 한 번, 1만 원 아래에서 한 번 더.
//      충전해서 기준 위로 올라가면 처음부터 다시 센다.
//   ② 문자를 못 보내면 이유와 함께 바로 알린다. 같은 이유로는 하루에 한 번만.
//   ③ 잔액을 세 시간 내리 못 보면 그것도 알린다(지켜보는 눈이 멀었는데 조용하면 안 된다). 하루에 한 번만.
//
//   받는 곳: .env SMS_ALERT_TO(쉼표로 여러 곳). 비어 있으면 office@forspay.com — 가맹점 신청 메일(MAIL_TO)과 따로 바꿀 수 있다.
//   보낸 기록은 alimtalk_logs 에 본사(98) 것으로 남긴다. UNIQUE(brand_id, kind, ref) 가 프로세스 두 개에서도 한 번만 보내게 한다.
//     kind: balance(기준 넘음·되돌아옴) · sms_fail(문자 실패) · balance_err(잔액 조회 실패). 가맹점 화면에는 안 보인다(자기 몰 기록만 읽는다).
//   ⚠ 여기서 나는 오류는 전부 삼킨다. 문자·결제 흐름을 막지 않는다.

export const 잔액기준 = [50000, 10000];   // 큰 것부터. 단계 1 = 5만 원 아래, 2 = 1만 원 아래
export const 단계 = (잔액) => 잔액기준.filter((x) => Number(잔액) < x).length;

const 본사 = 98;
const 받는곳 = () => String(process.env.SMS_ALERT_TO ?? '').trim() || 'office@forspay.com';
const 원 = (n) => Math.round(Number(n) || 0).toLocaleString('ko-KR');
const 가리기 = (v) => String(v ?? '').replace(/[0-9]{7,}/g, '***').slice(0, 200);   // 거절 문구에 받는 번호가 섞여 와도 메일에 싣지 않는다
const 안전 = (v) => String(v ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

// 보내자 잔액. 반환 { 잔액, 단문, 장문 } — 못 읽으면 던진다.
export const 잔액조회 = async () => {
    const { data } = await axios.post(`${String(process.env.BONAEJA_URL).replace(/\/+$/, '')}/api/msg/v1/remain`, new URLSearchParams({
        api_key: process.env.BONAEJA_ALIM_API_KEY, user_id: process.env.BONAEJA_ALIM_USER_ID,
    }), { timeout: 10000 });
    const 잔액 = data?.data?.TOTAL_DEPOSIT;
    if (Number(data?.code) !== 100 || 잔액 === undefined || 잔액 === null || !Number.isFinite(Number(잔액))) throw new Error(`${data?.code ?? ''} ${data?.message ?? '잔액 칸이 없음'}`.trim());
    return { 잔액: Number(잔액), 단문: Number(data.data.SMS_CNT) || 0, 장문: Number(data.data.LMS_CNT) || 0 };
};

const 잔액줄 = (r) => [`남은 잔액: ${원(r.잔액)}원`, `보낼 수 있는 문자: 짧은 문자 약 ${원(r.단문)}통 / 장문 약 ${원(r.장문)}통`];
const 영향줄 = '문자가 나가지 않아도 주문과 결제는 그대로 됩니다. 새 주문 알림과 링크결제 문자만 멈춥니다.';

// 한 번만 보내기: 기록을 먼저 잡고(UNIQUE) → 메일 → 결과. 메일이 실패하면 열쇠를 비켜 놓아 다음 차례에 다시 보낸다.
const 한번보내기 = async ({ kind, ref, 제목, 줄, code = null }) => {
    const 글 = 줄.join('\n');
    const [r] = await writePool.query(
        `INSERT IGNORE INTO alimtalk_logs (brand_id, kind, ref, recv_count, receivers, message, status, result_code, attempts) VALUES (?,?,?,0,'',?,'pending',?,1)`,
        [본사, kind, ref, 글, code]);
    if (!r?.affectedRows) return 'duplicate';
    const ok = await sendMail({
        to: 받는곳(), subject: `[ShopGo] ${제목}`, text: 글,
        html: `<div style="font-size:15px;line-height:1.8;color:#222">${줄.map((x) => (x ? 안전(x) : '&nbsp;')).join('<br>')}</div>`,
    });
    if (ok) await writePool.query(`UPDATE alimtalk_logs SET status='sent' WHERE id=?`, [r.insertId]);
    else await writePool.query(`UPDATE alimtalk_logs SET status='failed', ref=? WHERE id=?`, [`${ref}-x${r.insertId}`.slice(0, 64), r.insertId]);
    logger.info(`[문자 잔액] ${제목} — 메일 ${ok ? '보냄' : '실패'}`);
    return ok ? 'sent' : 'mail_failed';
};
const 지금시각 = () => new Date(Date.now() + 9 * 3600e3).toISOString(); // 한국 시각
const 오늘 = () => 지금시각().slice(0, 10);

// ① 한 시간마다. 마지막으로 알린 단계보다 낮아졌을 때만 메일.
let 조회실패 = 0;
export const 잔액점검 = async () => {
    try {
        if (!process.env.BONAEJA_URL || !process.env.BONAEJA_ALIM_API_KEY || !process.env.BONAEJA_ALIM_USER_ID) return 'off';
        let r;
        try { r = await 잔액조회(); 조회실패 = 0; } catch (e) {
            조회실패 += 1;
            logger.error(`[문자 잔액] 조회 실패 ${조회실패}번째: ${가리기(e?.message)}`);
            if (조회실패 < 3) return 'retry';
            return await 한번보내기({ kind: 'balance_err', ref: `err-${오늘()}`, 제목: '문자 잔액을 확인하지 못하고 있습니다', 줄: [
                `보내자에서 잔액을 ${조회실패}번 이어서 읽지 못했습니다.`, `이유: ${가리기(e?.message)}`, '',
                '보내자 사이트에 접속되는지, 잔액이 남아 있는지 확인해 주세요. 문자가 나가지 않고 있을 수 있습니다.'] });
        }
        // 알린 단계는 result_code 에 적어 둔다. 메일이 실패했거나 보내다 끊긴 줄은 세지 않으므로 한 시간 뒤 다시 보낸다.
        const [[앞]] = await writePool.query(`SELECT id, result_code FROM alimtalk_logs WHERE brand_id=? AND kind='balance' AND (status='sent' OR (status='pending' AND created_at > NOW() - INTERVAL 10 MINUTE)) ORDER BY id DESC LIMIT 1`, [본사]);
        const 전 = Number(앞?.result_code) || 0, 지금 = 단계(r.잔액), ref = `L${지금}-after-${앞?.id ?? 0}-${지금시각().slice(0, 13)}`;
        if (지금 === 전) return 'same';
        if (지금 < 전) { // 충전됨 — 메일 없이 단계만 되돌린다
            await writePool.query(`INSERT IGNORE INTO alimtalk_logs (brand_id, kind, ref, message, status, result_code) VALUES (?,'balance',?,?,'sent',?)`, [본사, ref, 잔액줄(r).join('\n'), 지금]);
            logger.info(`[문자 잔액] 충전됨 ${원(r.잔액)}원`);
            return 'recovered';
        }
        return await 한번보내기({ kind: 'balance', ref, code: 지금, 제목: `문자 잔액이 ${잔액기준[지금 - 1] / 10000}만 원 아래로 내려갔습니다`, 줄: [
            ...잔액줄(r), '', '잔액이 떨어지면 새 주문 알림과 링크결제 문자가 나가지 않습니다.', '보내자 사이트에서 충전해 주세요.'] });
    } catch (e) {
        if (e?.code !== 'ER_NO_SUCH_TABLE') logger.error(`[문자 잔액] 점검 오류: ${e?.sqlMessage || e?.message || e}`);
        return 'error';
    }
};

// ② 문자를 못 보냈을 때(order-alert.js · link-sms.js 가 부른다). 기다리지 않는다.
export const 문자실패알림 = async ({ 어디, code, message }) => {
    try {
        const r = await 잔액조회().catch(() => null);
        return await 한번보내기({ kind: 'sms_fail', ref: `fail-${오늘()}-${String(code ?? 'net').slice(0, 20)}`, 제목: '문자를 보내지 못했습니다', 줄: [
            `보내려던 문자: ${어디}`, `이유: ${[code, 가리기(message)].filter((x) => x !== null && x !== undefined && x !== '').join(' ') || '알 수 없음'}`,
            ...(r ? 잔액줄(r) : ['남은 잔액: 확인하지 못함']), '', 영향줄,
            '잔액이 모자라면 보내자 사이트에서 충전하고, 잔액이 남아 있으면 이 메일의 이유를 개발 담당에게 알려 주세요.', '같은 이유로는 하루에 한 번만 메일이 갑니다. 오늘 못 보낸 문자가 더 있을 수 있습니다.'] });
    } catch (e) {
        if (e?.code !== 'ER_NO_SUCH_TABLE') logger.error(`[문자 잔액] 실패 알림 오류: ${e?.sqlMessage || e?.message || e}`);
        return 'error';
    }
};
export const 문자실패알림예약 = (것) => { setImmediate(() => { 문자실패알림(것).catch(() => { /* 던지지 않지만 혹시 몰라 */ }); }); };
