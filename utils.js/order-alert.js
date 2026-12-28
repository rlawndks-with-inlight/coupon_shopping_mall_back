'use strict';
import axios from 'axios';
import 'dotenv/config';
import { readPool, writePool } from '../config/db-pool.js';
import { 묶음주문들 } from './pay-group.js';
import { 처리대기건수 } from './order-counts.js';
import logger from './winston/index.js';
import { 문자실패알림예약 } from './sms-balance.js';

// 가맹점 새 주문 알림 — 결제가 완료되면 그 몰이 정한 휴대폰으로 **문자**를 보낸다. 보내는 곳: 보내자(bonaeja), 우리 플랫폼 계정 하나.
//   2026-12-11 카카오 알림톡으로 만들었다가 2026-12-28 문자로 정했다(사장님). 테이블 이름의 alimtalk 은 그때 것이다.
//
// 흐름: 결제가 확정되는 곳(pay.controller 의 확정 함수들)이 새주문알림예약(trans_id) 를 부른다.
//   → 그 몰이 켜져 있고(alimtalk_settings, 가맹점 관리자가 설정관리 › 새 주문 알림에서 켠다) 설정이 다 있으면
//   → alimtalk_logs 에 「결제 하나당 한 줄」을 먼저 잡고(UNIQUE) → 보내고 → 결과를 적는다.
//
// 지키는 것
//   · 결제를 절대 막지 않는다. 여기서 나는 오류는 전부 삼키고 서버 로그에만 남긴다.
//     확정 응답도 기다리지 않는다(setImmediate) — 보내자가 느려도 손님 화면이 늦어지면 안 된다.
//   · 같은 결제에 두 번 보내지 않는다. 확정 경로가 여럿(결제 복귀·포스페이 웹훅·대조·PG 통지)이라
//     같은 결제가 여러 번 들어올 수 있다 — alimtalk_logs 의 UNIQUE(brand_id, kind, ref) 가 막는다.
//     「여러 곳으로 배송」 묶음은 결제가 하나이므로 묶음 번호(G) 하나로 한 번만 보낸다.
//   · 보낼 설정이 없으면 아무것도 남기지 않는다. 나중에 값을 넣었을 때 쌓인 옛 주문이 한꺼번에 나가지 않게.
//
// 보내자 문서: https://www.bonaeja.com/user/api?type=0 — POST /api/msg/v1/send, code 100 = 접수.
//   발신번호는 보내자에 미리 등록된 번호만 된다. 실제로 도착했는지는 알려 주지 않는다. code 100 은 「보내자가 받았다」까지다.

const 키이름 = {
    BONAEJA_URL: '보내자 주소',
    BONAEJA_ALIM_API_KEY: 'API 키',
    BONAEJA_ALIM_USER_ID: '보내자 아이디',
    BONAEJA_ALIM_SENDER: '발신번호',
};

// 무엇이 빠졌는지 — 화면에는 이름만 보여 준다(값은 절대 내보내지 않는다).
export const 알림준비상태 = () => {
    const 빠짐 = Object.keys(키이름).filter((k) => !String(process.env[k] ?? '').trim());
    return { ready: 빠짐.length === 0, missing: 빠짐.map((k) => 키이름[k]) };
};

// ─────────────────────────────────────────────────────────────
// 글 — 문자라 심사가 없다. 여기만 고치면 된다. 몰 이름이 짧으면 짧은 문자(90바이트) 한 통에 들어간다.
//   건수는 **처리 대기 건수** — 관리자 왼쪽 메뉴 「결제완료」「취소요청」 옆 숫자와 같은 값(utils.js/order-counts.js).
//   반품·교환 건수는 넣지 않는다 — 우리 주문 상태에 없어 늘 0건이 된다.
// ─────────────────────────────────────────────────────────────
const 수글 = (n) => Math.max(0, Math.round(Number(n) || 0)).toLocaleString('ko-KR');
export const 새주문글 = ({ 몰, 신규주문, 취소요청, 주소 }) => [
    `[SHOPGO] ${String(몰 ?? '').replace(/\s+/g, ' ').trim() || '쇼핑몰'}`,
    `신규주문 ${수글(신규주문)}건 · 취소요청 ${수글(취소요청)}건`,
    `https://${주소}`,
].join('\n');
const 장문제목 = '새 주문 알림';   // 장문(90바이트 초과)으로 나갈 때만 붙는다
// 그 몰 관리자 화면(/manager — 로그인 안 돼 있으면 로그인 화면이 먼저 뜬다). 몰 주소(brands.dns)가 이상하면 샵고 첫 화면으로.
export const 관리자주소 = (dns) => {
    const d = String(dns ?? '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d) ? `${d}/manager` : 'shopgo.co.kr';
};

// 받을 번호: 휴대폰만. 숫자만 남겨 010 은 11자리, 011·016~019 는 10~11자리.
export const 받을번호최대 = 3;
export const 휴대폰정리 = (v) => String(v ?? '').replace(/[^0-9]/g, '');
export const 휴대폰인가 = (v) => /^(010[0-9]{8}|01[16789][0-9]{7,8})$/.test(휴대폰정리(v)); // 010 은 11자리뿐
export const 번호목록 = (v) => [...new Set(String(v ?? '').split(',').map(휴대폰정리).filter(휴대폰인가))].slice(0, 받을번호최대);

// ─────────────────────────────────────────────────────────────
// 보내자 호출
// ─────────────────────────────────────────────────────────────
const 기다림 = 10000; // 보내자가 응답하지 않을 때 10초에서 끊는다

// 번호 여럿은 쉼표로 이어 한 번에 보낸다. 반환 { ok, code, message }. 던지지 않는다.
//   90바이트를 넘으면 장문. 문자망은 한글을 2바이트로 센다. 줄바꿈은 2바이트로 넉넉히 센다(문서: 시스템마다 다름).
export const 문자바이트 = (글) => [...String(글 ?? '')].reduce((n, c) => n + (c === '\n' || c.codePointAt(0) > 127 ? 2 : 1), 0);
export const 문자보내기 = async ({ 받는번호 = [], 글 }) => {
    const 준비 = 알림준비상태();
    if (!준비.ready) return { ok: false, code: null, message: `준비 안 됨: ${준비.missing.join(', ')}` };
    if (!받는번호.length) return { ok: false, code: null, message: '받을 번호가 없습니다.' };
    const 장문 = 문자바이트(글) > 90;
    try {
        const { data } = await axios.post(`${String(process.env.BONAEJA_URL).replace(/\/+$/, '')}/api/msg/v1/send`, new URLSearchParams({
            api_key: process.env.BONAEJA_ALIM_API_KEY, user_id: process.env.BONAEJA_ALIM_USER_ID, sender: process.env.BONAEJA_ALIM_SENDER,
            receiver: 받는번호.join(','), msg: 글, msg_type: 장문 ? 'lms' : 'sms', ...(장문 ? { title: 장문제목 } : {}),
        }), { timeout: 기다림 });
        return { ok: Number(data?.code) === 100, code: Number(data?.code), message: String(data?.message ?? '').slice(0, 250) };
    } catch (e) {
        return { ok: false, code: null, message: String(e?.response?.data?.message || e?.message || e).slice(0, 250) };
    }
};

// ─────────────────────────────────────────────────────────────
// 설정 · 기록
// ─────────────────────────────────────────────────────────────
export const 설정읽기 = async (brand_id) => {
    const [[행]] = await readPool.query(`SELECT brand_id, new_order_on, phones FROM alimtalk_settings WHERE brand_id=?`, [brand_id]);
    return { new_order_on: Number(행?.new_order_on) === 1, phones: 번호목록(행?.phones) };
};

// 한 결제에 한 줄. 이미 있으면(다른 경로가 먼저 잡음) false.
const 기록잡기 = async ({ brand_id, kind, ref, trans_id = null, 받는번호, 글, created_by = null }) => {
    const [r] = await writePool.query(
        `INSERT IGNORE INTO alimtalk_logs (brand_id, kind, ref, trans_id, recv_count, receivers, message, status, attempts, created_by)
         VALUES (?,?,?,?,?,?,?, 'pending', 0, ?)`,
        [brand_id, kind, String(ref).slice(0, 64), trans_id, 받는번호.length, 받는번호.join(','), 글, created_by]);
    return r?.affectedRows ? r.insertId : 0;
};
const 기록마침 = async (id, 결과) => {
    await writePool.query(
        `UPDATE alimtalk_logs SET status=?, result_code=?, result_msg=?, attempts=attempts+1 WHERE id=?`,
        [결과.ok ? 'sent' : 'failed', 결과.code, 결과.message || null, id]);
};

// 그 몰의 지금 건수로 글을 만든다. 건수는 보내는 순간의 처리 대기 건수(방금 확정된 주문도 들어 있다 — 읽기·쓰기 DB 가 같은 서버).
const 지금글 = async (brand_id) => {
    const [[brand]] = await readPool.query(`SELECT name, dns FROM brands WHERE id=?`, [brand_id]);
    const 건수 = await 처리대기건수(brand_id);
    return 새주문글({ 몰: brand?.name, 신규주문: 건수.paid, 취소요청: 건수.cancel_request, 주소: 관리자주소(brand?.dns) });
};

// 새 주문 알림 글 만들기 — 읽기만 한다(검사·미리보기에서도 쓴다).
// 묶음이면 묶음 전체가 한 결제다: 기록 열쇠는 묶음 번호(G) 하나.
// 반환 { ref, 글, 첫주문id } 또는 { 안함: 'not_paid' }.
export const 새주문글만들기 = async (trx) => {
    const 줄 = trx.pay_group ? await 묶음주문들(trx) : [trx];
    const 첫줄 = 줄[0] ?? trx;
    const 살아있음 = 줄.filter((r) => Number(r.trx_status) >= 5 && Number(r.is_cancel_trans) !== 1);
    if (!살아있음.length) return { 안함: 'not_paid' };
    const ref = trx.pay_group ? `G${trx.pay_group}` : `T${trx.id}`;
    return { ref, 글: await 지금글(trx.brand_id), 첫주문id: 첫줄.id };
};
export const 주문읽기 = async (trans_id) => {
    const [[trx]] = await readPool.query(
        `SELECT id, brand_id, ord_num, pay_group, item_name, amount, created_at, trx_status, is_cancel, is_cancel_trans FROM transactions WHERE id=?`, [trans_id]);
    return trx ?? null;
};

// 새 주문 알림 한 건. 반환은 무엇을 했는지(로그·검사용). **절대 던지지 않는다.**
export const 새주문알림 = async (trans_id) => {
    try {
        if (!알림준비상태().ready) return 'not_ready';
        const trx = await 주문읽기(trans_id);
        if (!trx || Number(trx.is_cancel) === 1) return 'no_trx';
        const 설정 = await 설정읽기(trx.brand_id);
        if (!설정.new_order_on || !설정.phones.length) return 'off';
        const 만든것 = await 새주문글만들기(trx);
        if (만든것.안함) return 만든것.안함;
        const { ref, 글 } = 만든것;

        const id = await 기록잡기({ brand_id: trx.brand_id, kind: 'new_order', ref, trans_id: 만든것.첫주문id, 받는번호: 설정.phones, 글 });
        if (!id) return 'duplicate';
        const 결과 = await 문자보내기({ 받는번호: 설정.phones, 글 });
        await 기록마침(id, 결과);
        if (!결과.ok) {
            logger.error(`[새 주문 알림] 실패 brand=${trx.brand_id} ref=${ref}: ${결과.code ?? ''} ${결과.message}`);
            문자실패알림예약({ 어디: '새 주문 알림', code: 결과.code, message: 결과.message }); // 본사에 메일(하루 한 번)
        }
        return 결과.ok ? 'sent' : 'failed';
    } catch (e) {
        // 테이블이 아직 없으면(마이그레이션 전) 조용히 지나간다
        if (e?.code !== 'ER_NO_SUCH_TABLE') logger.error(`[새 주문 알림] 오류 trans_id=${trans_id}: ${e?.sqlMessage || e?.message || e}`);
        return 'error';
    }
};

// 결제 확정 직후 부르는 곳. 응답을 기다리지 않는다.
export const 새주문알림예약 = (trans_id) => {
    if (!(Number(trans_id) > 0)) return;
    setImmediate(() => { 새주문알림(Number(trans_id)).catch(() => { /* 새주문알림은 던지지 않지만 혹시 몰라 */ }); });
};

// 관리자가 보낸 결제 링크로 결제됐을 때(2026-12-28) — 새 주문 알림을 켠 몰에 같은 번호로 알린다.
//   쇼핑몰 주문이 아니라서 「신규주문 N건」에 들어가지 않는다. 그래서 금액을 적은 글을 따로 보낸다. 링크 하나에 한 번(ref = L<id>).
export const 링크결제글 = ({ 몰, 금액, 주소 }) => [
    `[SHOPGO] ${String(몰 ?? '').replace(/\s+/g, ' ').trim() || '쇼핑몰'}`,
    `결제 링크 ${수글(금액)}원 결제완료`,
    `https://${주소}`,
].join('\n');
export const 링크결제알림 = async ({ brand_id, id, amount }) => {
    try {
        if (!알림준비상태().ready) return 'not_ready';
        const 설정 = await 설정읽기(brand_id);
        if (!설정.new_order_on || !설정.phones.length) return 'off';
        const [[brand]] = await readPool.query(`SELECT name, dns FROM brands WHERE id=?`, [brand_id]);
        const 글 = 링크결제글({ 몰: brand?.name, 금액: amount, 주소: 관리자주소(brand?.dns) });
        const 줄 = await 기록잡기({ brand_id, kind: 'pay_link', ref: `L${id}`, 받는번호: 설정.phones, 글 });
        if (!줄) return 'duplicate';
        const 결과 = await 문자보내기({ 받는번호: 설정.phones, 글 });
        await 기록마침(줄, 결과);
        if (!결과.ok) {
            logger.error(`[결제 링크 알림] 실패 brand=${brand_id} id=${id}: ${결과.code ?? ''} ${결과.message}`);
            문자실패알림예약({ 어디: '결제 링크 결제완료 알림', code: 결과.code, message: 결과.message });
        }
        return 결과.ok ? 'sent' : 'failed';
    } catch (e) {
        logger.error(`[결제 링크 알림] 오류 brand=${brand_id} id=${id}: ${e?.sqlMessage || e?.message || e}`);
        return 'error';
    }
};
export const 링크결제알림예약 = (것) => { setImmediate(() => { 링크결제알림(것).catch(() => { /* 던지지 않지만 혹시 몰라 */ }); }); };

// 시험 문자 — 설정 화면의 「시험 문자 보내기」. 실제로 나갈 글에 그 몰의 지금 건수를 넣어 그 몰의 받을 번호로 보낸다.
export const 시험알림 = async ({ brand_id, created_by }) => {
    const 준비 = 알림준비상태();
    if (!준비.ready) return { ok: false, message: '지금은 문자를 보낼 수 없습니다. 본사에 문의해 주세요.' };
    const 설정 = await 설정읽기(brand_id);
    if (!설정.phones.length) return { ok: false, message: '받을 번호를 먼저 저장해 주세요.' };
    const 글 = await 지금글(brand_id);
    const id = await 기록잡기({ brand_id, kind: 'test', ref: `test-${Date.now()}`, 받는번호: 설정.phones, 글, created_by });
    const 결과 = await 문자보내기({ 받는번호: 설정.phones, 글 });
    if (id) await 기록마침(id, 결과);
    if (!결과.ok) 문자실패알림예약({ 어디: '새 주문 알림 시험 문자', code: 결과.code, message: 결과.message });
    return { ok: 결과.ok, message: 결과.ok ? `${설정.phones.length}개 번호로 시험 문자를 보냈습니다.` : `보내지 못했습니다. ${결과.code ?? ''} ${결과.message}`.trim() };
};
