'use strict';
import axios from 'axios';
import 'dotenv/config';
import { readPool, writePool } from '../config/db-pool.js';
import { 묶음주문들 } from './pay-group.js';
import { 처리대기건수 } from './order-counts.js';
import logger from './winston/index.js';

// 가맹점 새 주문 알림톡(2026-12-11). 보내는 곳: 보내자(bonaeja) 알림톡 API, 우리 플랫폼 계정 하나.
//
// 흐름: 결제가 확정되는 곳(pay.controller 의 확정 함수들)이 새주문알림예약(trans_id) 를 부른다.
//   → 그 몰이 켜져 있고(alimtalk_settings, 지금은 본사만 켤 수 있다) 키가 다 있으면
//   → alimtalk_logs 에 「결제 하나당 한 줄」을 먼저 잡고(UNIQUE) → 보내고 → 결과를 적는다.
//
// 지키는 것
//   · 결제를 절대 막지 않는다. 여기서 나는 오류는 전부 삼키고 서버 로그에만 남긴다.
//     확정 응답도 기다리지 않는다(setImmediate) — 보내자가 느려도 손님 화면이 늦어지면 안 된다.
//   · 같은 결제에 두 번 보내지 않는다. 확정 경로가 여럿(결제 복귀·포스페이 웹훅·대조·PG 통지)이라
//     같은 결제가 여러 번 들어올 수 있다 — alimtalk_logs 의 UNIQUE(brand_id, kind, ref) 가 막는다.
//     「여러 곳으로 배송」 묶음은 결제가 하나이므로 묶음 번호(G) 하나로 한 번만 보낸다.
//   · 키가 없으면 아무것도 남기지 않는다. 나중에 키를 넣었을 때 쌓인 옛 주문이 한꺼번에 나가지 않게.
//
// 보내자 문서: https://www.bonaeja.com/user/api?type=0
//   토큰(POST /api/alimtalk/v1/token/create/:num/:unit) → 전송(POST /api/alimtalk/v1/send). code 100 = 접수.
//   ⚠ 토큰에 서버 정보가 들어 있어 서버마다 따로 받아야 한다(문서). 그래서 발송은 백엔드 서버에서만 한다.
//   ⚠ 문서와 달리 분 단위(i) 토큰은 -997 로 거절된다(2026-12-11 서버에서 확인). 시간·일 단위만 쓴다.
//   ⚠ 응답의 만료 시각(expired)은 UTC 로 온다(1시간 토큰을 13:18 KST 에 받았더니 05:18 로 옴).
//   발송 결과(실제 도착)는 알려 주지 않는다. code 100 은 「보내자가 받았다」까지다.

const 키이름 = {
    BONAEJA_URL: '보내자 주소',
    BONAEJA_ALIM_API_KEY: 'API 키',
    BONAEJA_ALIM_USER_ID: '보내자 아이디',
    BONAEJA_ALIM_SENDER: '발신번호',
    BONAEJA_ALIM_SENDER_KEY: '발신프로필 키',
    BONAEJA_ALIM_TPL_NEW_ORDER: '템플릿 코드',
};

// 무엇이 빠졌는지 — 화면에는 이름만 보여 준다(값은 절대 내보내지 않는다).
export const 알림톡준비상태 = () => {
    const 빠짐 = Object.keys(키이름).filter((k) => !String(process.env[k] ?? '').trim());
    return { ready: 빠짐.length === 0, missing: 빠짐.map((k) => 키이름[k]) };
};

// ─────────────────────────────────────────────────────────────
// 템플릿 — 카카오가 승인한 글과 **글자 하나까지** 같아야 나간다(다르면 보내자가 거절).
// 검수에서 문구가 바뀌면 여기 한 곳만 고친다. 줄바꿈·공백·기호도 그대로(가운뎃점은 U+00B7).
// 검사: front scripts/checks/alimtalk.mjs 가 변수·줄 모양·단추를 본다.
//
// 2026-12-15 요청으로 간소화: 몰 이름 + 건수 한 줄 + 「판매자센터 바로가기」 단추.
//   건수는 **처리 대기 건수** — 관리자 왼쪽 메뉴 「결제완료」「취소요청」 옆 숫자와 같은 값(utils.js/order-counts.js).
//   요청서의 「반품 N건 · 교환 N건」 줄은 뺐다 — 우리 주문 상태에 반품·교환이 없어 늘 0건이 된다
//   (출고 전 취소는 「취소요청」으로 세고, 출고 뒤 반품·교환은 손님이 판매자에게 직접 문의한다 — 시스템에 기록이 없다).
//   나중에 반품·교환 기능이 생기면 템플릿을 다시 심사받아야 한다.
// ─────────────────────────────────────────────────────────────
export const 새주문템플릿 = [
    '[SHOPGO] #{쇼핑몰명}',
    '',
    '신규주문 #{신규주문}건 · 취소요청 #{취소요청}건',
].join('\n');
export const 새주문제목 = '새 주문 알림';
// 웹링크 단추 — 이름엔 변수를 못 쓴다(카카오 심사 가이드). 주소는 몰마다 달라 변수로 둔다(https:// 는 고정).
export const 새주문단추 = { name: '판매자센터 바로가기', 링크: 'https://#{관리자주소}' };
// 그 몰 관리자 화면(/manager — 로그인 안 돼 있으면 로그인 화면이 먼저 뜬다). 몰 주소(brands.dns)가 이상하면 샵고 첫 화면으로.
export const 관리자주소 = (dns) => {
    const d = String(dns ?? '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d) ? `${d}/manager` : 'shopgo.co.kr';
};

// 변수 값 — 템플릿 안 #{...} 와 같은 글자로만 바꾼다. 값 안의 #{ 는 지워서 다시 바뀌지 않게 한다.
export const 템플릿채우기 = (템플릿, 값 = {}) => String(템플릿).replace(/#\{([^}]+)\}/g, (_, 이름) =>
    String(값?.[이름] ?? '').replace(/#\{/g, '#').replace(/[\r\n]+/g, ' ').trim());

const 수글 = (n) => Math.max(0, Math.round(Number(n) || 0)).toLocaleString('ko-KR');

// 받을 번호: 휴대폰만(알림톡은 카카오톡 가입 휴대폰으로 간다). 숫자만 남겨 010 은 11자리, 011·016~019 는 10~11자리.
export const 받을번호최대 = 3;
export const 휴대폰정리 = (v) => String(v ?? '').replace(/[^0-9]/g, '');
export const 휴대폰인가 = (v) => /^(010[0-9]{8}|01[16789][0-9]{7,8})$/.test(휴대폰정리(v)); // 010 은 11자리뿐
export const 번호목록 = (v) => [...new Set(String(v ?? '').split(',').map(휴대폰정리).filter(휴대폰인가))].slice(0, 받을번호최대);

// ─────────────────────────────────────────────────────────────
// 보내자 호출
// ─────────────────────────────────────────────────────────────
const 기본주소 = () => String(process.env.BONAEJA_URL || '').replace(/\/+$/, '');
const 인증 = () => ({ api_key: process.env.BONAEJA_ALIM_API_KEY, user_id: process.env.BONAEJA_ALIM_USER_ID });
const 폼 = (o) => new URLSearchParams(Object.entries(o).map(([k, v]) => [k, String(v ?? '')]));
const 기다림 = 10000; // 보내자가 응답하지 않을 때 10초에서 끊는다

let 토큰칸 = { token: '', 쓸수있는때: 0 };
// 하루짜리를 받아 쓰되, 만료 30분 전에 새로 받는다. 만료 시각을 못 읽으면 1시간만 쓴다.
export const 토큰받기 = async (새로 = false) => {
    if (!새로 && 토큰칸.token && Date.now() < 토큰칸.쓸수있는때) return 토큰칸.token;
    const { data } = await axios.post(`${기본주소()}/api/alimtalk/v1/token/create/1/d`, 폼(인증()), { timeout: 기다림 });
    const token = String(data?.data?.token ?? '');
    if (Number(data?.code) !== 100 || !token) throw new Error(`알림톡 토큰 발급 실패(${data?.code ?? '?'} ${data?.message ?? ''})`);
    const 만료 = Date.parse(String(data?.data?.expired ?? '').replace(' ', 'T') + 'Z');
    const 지금 = Date.now();
    토큰칸 = { token, 쓸수있는때: Number.isFinite(만료) && 만료 > 지금 ? Math.min(만료 - 30 * 60 * 1000, 지금 + 12 * 3600 * 1000) : 지금 + 3600 * 1000 };
    return token;
};

// 받는 사람 여럿에게 같은 글 — 보내자는 receiver_1…500 로 한 번에 받는다.
// 반환 { ok, code, message }. 던지지 않는다.
export const 알림톡보내기 = async ({ 받는번호 = [], 글, 단추링크 = null, 제목 = 새주문제목, 템플릿코드 = process.env.BONAEJA_ALIM_TPL_NEW_ORDER }) => {
    const 준비 = 알림톡준비상태();
    if (!준비.ready) return { ok: false, code: null, message: `준비 안 됨: ${준비.missing.join(', ')}` };
    if (!받는번호.length) return { ok: false, code: null, message: '받을 번호가 없습니다.' };
    const 한번 = async (새토큰) => {
        const token = await 토큰받기(새토큰);
        const 본문 = {
            ...인증(), token, senderkey: process.env.BONAEJA_ALIM_SENDER_KEY, tpl_code: 템플릿코드, sender: 휴대폰정리(process.env.BONAEJA_ALIM_SENDER),
        };
        // 단추는 템플릿에 등록한 것과 이름·종류가 같아야 한다. 링크는 변수를 채운 실제 주소.
        const 단추 = 단추링크 ? JSON.stringify({ button: [{ name: 새주문단추.name, linkType: 'WL', linkMo: 단추링크, linkPc: 단추링크 }] }) : null;
        받는번호.forEach((n, i) => {
            본문[`receiver_${i + 1}`] = n; 본문[`subject_${i + 1}`] = 제목; 본문[`msg_${i + 1}`] = 글;
            if (단추) 본문[`button_${i + 1}`] = 단추;
        });
        const { data } = await axios.post(`${기본주소()}/api/alimtalk/v1/send`, 폼(본문), { timeout: 기다림 });
        return { ok: Number(data?.code) === 100, code: Number(data?.code), message: String(data?.message ?? '').slice(0, 250) };
    };
    try {
        let r = await 한번(false);
        // 토큰 문제로 거절되면 새 토큰으로 한 번만 다시 — 다른 거절(템플릿 불일치 등)은 다시 보내도 같으니 그대로 둔다.
        if (!r.ok && /토큰|token/i.test(r.message)) r = await 한번(true);
        return r;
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

// 새 주문 알림 글 만들기 — 읽기만 한다(검사·미리보기에서도 쓴다).
// 묶음이면 묶음 전체가 한 결제다: 기록 열쇠는 묶음 번호(G) 하나.
// 건수는 보내는 순간의 처리 대기 건수(방금 확정된 이 주문도 들어 있다 — 읽기·쓰기 DB 가 같은 서버).
// 반환 { ref, 글, 단추링크, 첫주문id } 또는 { 안함: 'not_paid' }.
export const 새주문글만들기 = async (trx) => {
    const 줄 = trx.pay_group ? await 묶음주문들(trx) : [trx];
    const 첫줄 = 줄[0] ?? trx;
    const 살아있음 = 줄.filter((r) => Number(r.trx_status) >= 5 && Number(r.is_cancel_trans) !== 1);
    if (!살아있음.length) return { 안함: 'not_paid' };
    const ref = trx.pay_group ? `G${trx.pay_group}` : `T${trx.id}`;
    const [[brand]] = await readPool.query(`SELECT name, dns FROM brands WHERE id=?`, [trx.brand_id]);
    const 건수 = await 처리대기건수(trx.brand_id);
    const 글 = 템플릿채우기(새주문템플릿, {
        쇼핑몰명: brand?.name || '쇼핑몰',
        신규주문: 수글(건수.paid),
        취소요청: 수글(건수.cancel_request),
    });
    const 단추링크 = 템플릿채우기(새주문단추.링크, { 관리자주소: 관리자주소(brand?.dns) });
    return { ref, 글, 단추링크, 첫주문id: 첫줄.id };
};
export const 주문읽기 = async (trans_id) => {
    const [[trx]] = await readPool.query(
        `SELECT id, brand_id, ord_num, pay_group, item_name, amount, created_at, trx_status, is_cancel, is_cancel_trans FROM transactions WHERE id=?`, [trans_id]);
    return trx ?? null;
};

// 새 주문 알림 한 건. 반환은 무엇을 했는지(로그·검사용). **절대 던지지 않는다.**
export const 새주문알림 = async (trans_id) => {
    try {
        if (!알림톡준비상태().ready) return 'not_ready';
        const trx = await 주문읽기(trans_id);
        if (!trx || Number(trx.is_cancel) === 1) return 'no_trx';
        const 설정 = await 설정읽기(trx.brand_id);
        if (!설정.new_order_on || !설정.phones.length) return 'off';
        const 만든것 = await 새주문글만들기(trx);
        if (만든것.안함) return 만든것.안함;
        const { ref, 글, 단추링크 } = 만든것;

        const id = await 기록잡기({ brand_id: trx.brand_id, kind: 'new_order', ref, trans_id: 만든것.첫주문id, 받는번호: 설정.phones, 글 });
        if (!id) return 'duplicate';
        const 결과 = await 알림톡보내기({ 받는번호: 설정.phones, 글, 단추링크 });
        await 기록마침(id, 결과);
        if (!결과.ok) logger.error(`[알림톡] 새 주문 알림 실패 brand=${trx.brand_id} ref=${ref}: ${결과.code ?? ''} ${결과.message}`);
        return 결과.ok ? 'sent' : 'failed';
    } catch (e) {
        // 테이블이 아직 없으면(마이그레이션 전) 조용히 지나간다
        if (e?.code !== 'ER_NO_SUCH_TABLE') logger.error(`[알림톡] 새 주문 알림 오류 trans_id=${trans_id}: ${e?.sqlMessage || e?.message || e}`);
        return 'error';
    }
};

// 결제 확정 직후 부르는 곳. 응답을 기다리지 않는다.
export const 새주문알림예약 = (trans_id) => {
    if (!(Number(trans_id) > 0)) return;
    setImmediate(() => { 새주문알림(Number(trans_id)).catch(() => { /* 새주문알림은 던지지 않지만 혹시 몰라 */ }); });
};

// 시험 발송 — 본사 화면의 「시험 발송」. 실제 템플릿에 그 몰의 지금 건수를 넣어 그 몰의 받을 번호로 보낸다.
export const 시험알림 = async ({ brand_id, created_by }) => {
    const 준비 = 알림톡준비상태();
    if (!준비.ready) return { ok: false, message: `아직 보낼 수 없습니다. 빠진 것: ${준비.missing.join(', ')}` };
    const 설정 = await 설정읽기(brand_id);
    if (!설정.phones.length) return { ok: false, message: '받을 번호를 먼저 넣어 주세요.' };
    const [[brand]] = await readPool.query(`SELECT name, dns FROM brands WHERE id=?`, [brand_id]);
    const 건수 = await 처리대기건수(brand_id);
    const 글 = 템플릿채우기(새주문템플릿, { 쇼핑몰명: brand?.name || '쇼핑몰', 신규주문: 수글(건수.paid), 취소요청: 수글(건수.cancel_request) });
    const 단추링크 = 템플릿채우기(새주문단추.링크, { 관리자주소: 관리자주소(brand?.dns) });
    const id = await 기록잡기({ brand_id, kind: 'test', ref: `test-${Date.now()}`, 받는번호: 설정.phones, 글, created_by });
    const 결과 = await 알림톡보내기({ 받는번호: 설정.phones, 글, 단추링크 });
    if (id) await 기록마침(id, 결과);
    return { ok: 결과.ok, message: 결과.ok ? `${설정.phones.length}개 번호로 보냈습니다.` : `보내지 못했습니다. ${결과.code ?? ''} ${결과.message}`.trim() };
};
