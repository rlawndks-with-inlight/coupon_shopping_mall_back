'use strict';
import axios from 'axios';
import crypto from 'crypto';
import { 수단거절안내 } from './fail-reason.js';

/**
 * 포스페이(Forspay) External API (SAMW) 연동 헬퍼 — 인증결제(direct_pg_ui)
 * 문서: 협력사 제공 external-api (checkout session → PG 결제창 → return/webhook)
 *
 * 인증정보는 payment_modules 테이블(trx_type=41)에 저장:
 *   - 결제키(pay_key) = Forspay App key  (Authorization: Bearer {app_key})
 *   - MID            = pg_provider_id (선택, 특정 PG 고정용. 비우면 포스페이 자동 라우팅)
 *   - TID            = sign_key (선택, 웹훅 서명 검증용)
 *
 * ★ Base URL: 테스트 호스트 = https://api.forspay.net (2026-07-30 협력사 제공, ping 200 확인).
 *   운영 호스트가 다를 수 있으니 전환 시 이 상수(또는 env FORSPAY_API_BASE) 교체.
 *   ※ 경로 주의: 문서에는 /api/v1/samw/... 로 돼 있으나 실제 서버는 samw 없이 /api/v1/... 로 동작함(실측 확인).
 */
export const FORSPAY_API_BASE = process.env.FORSPAY_API_BASE || 'https://api.forspay.net';

const authHeaders = (app_key) => ({
    'Content-Type': 'application/json',
    Authorization: `Bearer ${app_key}`,
});

// ─────────────────────────────────────────────────────────────
// 포스페이 결제수단 카탈로그 — 프론트 노출 + 백엔드 파라미터 매핑의 공용 단일 소스
//   pg_method_id: 0=신용카드 1=실시간계좌이체 3=간편결제(+route) 5=해외결제(+foreign_method)
//   route(간편결제): 0=카카오 1=네이버 4=페이코 5=토스   /   foreign_method(해외): card/alipay/wechat/linepay
//   ⚠ 2026-10-26 포스페이 API 변경: 알리페이·위챗페이·라인페이는 간편결제가 아니라 해외결제 세부 수단이다.
//     간편결제 route 2·3·6 요청은 PV433 으로 거절된다 → 라인페이는 pg_method_id=5 + foreign_method=linepay.
//     국내 전용 가맹점은 라인페이를 못 쓴다(PV413) — ping 의 sub_methods 로 거른다(forspay-allowed.js).
//   pending=true 는 협력사 확인 전이라 기본 비활성 (삼성페이: route 값 미정)
// ─────────────────────────────────────────────────────────────
export const FORSPAY_METHODS = [
    { key: 'card',         label: '신용카드',        desc: '국내에서 발행된 신용·체크카드로 결제합니다.',            pg_method_id: 0 },
    { key: 'bank',         label: '실시간계좌이체',  desc: '은행 계좌에서 실시간 이체로 결제합니다.',                pg_method_id: 1 },
    { key: 'kakaopay',     label: '카카오페이',      desc: '카카오페이로 간편하게 결제합니다.',                      pg_method_id: 3, route: 0 },
    { key: 'naverpay',     label: '네이버페이',      desc: '네이버페이로 간편하게 결제합니다.',                      pg_method_id: 3, route: 1 },
    // 페이코·토스페이 — 2026-10-26 API 변경 문서의 간편결제 지갑(route 4·5). sub_methods 에서 허용된 몰에만 보인다.
    { key: 'payco',        label: '페이코',          desc: '페이코로 간편하게 결제합니다.',                          pg_method_id: 3, route: 4 },
    { key: 'tosspay',      label: '토스페이',        desc: '토스페이로 간편하게 결제합니다.',                        pg_method_id: 3, route: 5 },
    { key: 'foreign_card', label: '해외발행카드',    desc: '해외에서 발행된 카드로 결제합니다. (Visa/Mastercard 등)', pg_method_id: 5, foreign_method: 'card' },
    { key: 'wechat',       label: '위챗페이',        desc: '위챗페이(WeChat Pay)로 결제합니다.',                    pg_method_id: 5, foreign_method: 'wechat' },
    { key: 'alipay',       label: '알리페이',        desc: '알리페이(Alipay)로 결제합니다.',                        pg_method_id: 5, foreign_method: 'alipay' },
    { key: 'samsungpay',   label: '삼성페이',        desc: '삼성페이로 결제합니다.',                                pg_method_id: 3, route: null, pending: true },
    // 라인페이는 맨 뒤 — 이 배열 순서가 곧 주문서 결제수단 순서다(포스페이는 순서를 주지 않는다). 2026-10-14 사장님 요청.
    { key: 'linepay',      label: '라인페이',        desc: '라인페이로 간편하게 결제합니다.',                        pg_method_id: 5, foreign_method: 'linepay' },
    // 링크결제 — 결제창을 바로 열지 않고 결제 주소를 손님에게 준다(2026-12-23, utils.js/payments/forspay-link.js).
    //   포스페이 결제창 수단이 아니라 별도 API(/payment-links)다. 키에 payment_link 권한이 있어야 해서,
    //   결제모듈에서 켠 몰(forspay_config.methods.link.enabled)에만 보인다 — ping 으로는 권한을 알 수 없다.
    //   링크 안에서 손님이 카드 등을 고르므로 대분류는 카드(0)로 두어, 카드가 막힌 몰에서는 함께 숨는다.
    { key: 'link',         label: '링크결제',        desc: '결제 링크를 받아 휴대폰으로 결제하거나, 결제할 분에게 보냅니다.', pg_method_id: 0, optIn: true },
];
export const getForspayMethod = (key) => FORSPAY_METHODS.find((m) => m.key === String(key || '')) || null;

// 체크아웃 세션 생성 (POST /api/v1/checkout/sessions) — direct_pg_ui
export const createSession = async ({
    app_key, base = FORSPAY_API_BASE,
    amount, item_name, buyer_name, ord_num,
    pg_method_id = 0, pg_provider_id, route, foreign_method, return_url,
    user_agent = 'WP', buyer_phone, buyer_email, billaddrcity,
    payment_currency = 'KRW', currency, order_currency,
    // 'direct_pg_ui'(PG 페이지 URL) 또는 'forspay_ui'(포스페이 자체 결제 팝업 + 메시징).
    checkout_mode = 'direct_pg_ui',
} = {}) => {
    const body = {
        checkout_mode,
        amount: parseInt(amount, 10) || 0,
        item_name: (item_name ?? '상품').toString().slice(0, 100),
        buyer_name: (buyer_name ?? '').toString().slice(0, 50),
        ord_num: String(ord_num ?? ''),
        pg_method_id,
        return_url,
        user_agent,
        payment_currency,
    };
    if (pg_provider_id !== undefined && pg_provider_id !== null && String(pg_provider_id).trim() !== '') {
        body.pg_provider_id = parseInt(pg_provider_id, 10);
    }
    // 간편결제(pg_method_id=3) 하위 서비스: route (0=카카오 1=네이버 3=라인 …)
    if (route !== undefined && route !== null && String(route).trim() !== '') {
        body.route = parseInt(route, 10);
    }
    // 해외결제(pg_method_id=5) 하위 수단 및 통화/청구지
    if (foreign_method) body.foreign_method = String(foreign_method);
    if (currency) body.currency = String(currency).slice(0, 4);
    if (order_currency) body.order_currency = String(order_currency).slice(0, 4);
    if (buyer_email) body.buyer_email = String(buyer_email).slice(0, 100);   // 해외 카드 권장
    if (billaddrcity) body.billaddrcity = String(billaddrcity).slice(0, 100); // 해외 카드 청구지
    if (buyer_phone) body.buyer_phone = String(buyer_phone).slice(0, 20);
    const { data } = await axios.post(`${base}/api/v1/checkout/sessions`, body, { headers: authHeaders(app_key) });
    return data;
};

// launch payload 조회 (POST /checkout/sessions/{order_code}/pay) — create가 launch_page_url을 안 주면 사용
export const getLaunch = async ({ app_key, base = FORSPAY_API_BASE, order_code, return_url, user_agent = 'WP' } = {}) => {
    const body = {};
    if (return_url) body.return_url = return_url;
    if (user_agent) body.user_agent = user_agent;
    const { data } = await axios.post(`${base}/api/v1/checkout/sessions/${order_code}/pay`, body, { headers: authHeaders(app_key) });
    return data;
};

// 거래 조회 (GET /api/v1/transactions/{ord_num}?cxl_seq=0) — status: approved / cancelled
//   timeout(ms): 무한대기 방지. 결제 return/webhook 경로는 기본 넉넉히, 대사 배치는 짧게 넘긴다.
export const getTransaction = async ({ app_key, base = FORSPAY_API_BASE, ord_num, cxl_seq = 0, timeout = 10000 } = {}) => {
    const { data } = await axios.get(
        `${base}/api/v1/transactions/${encodeURIComponent(ord_num)}?cxl_seq=${cxl_seq}`,
        { headers: authHeaders(app_key), timeout }
    );
    return data;
};

// 취소 레코드 조회 — 포스페이는 취소를 '원승인(cxl_seq=0)의 is_cancel 변경' 이 아니라
// cxl_seq=1,2,… 에 별도 레코드(status=cancelled, amount 음수)로 INSERT 한다(2026-09-03 협력사 답변).
// 그래서 cxl_seq=0 만 봐서는 취소를 절대 알 수 없다. 1부터 차례로 읽고 없으면(409 not_found) 멈춘다.
//   반환: { records: [...], cancelledTotal: 취소 합계(양수), cancelledAt: 마지막 취소 시각 }
// beforeEach: 조회 한 번마다 먼저 기다릴 함수(선택). 대사 스크립트가 포스페이 분당 한도를 넘지 않게 쓴다.
export const getCancelRecords = async ({ app_key, base = FORSPAY_API_BASE, ord_num, max = 20, timeout = 8000, beforeEach = null } = {}) => {
    const records = [];
    for (let seq = 1; seq <= max; seq++) {
        let rec;
        try {
            if (beforeEach) await beforeEach();
            rec = await getTransaction({ app_key, base, ord_num, cxl_seq: seq, timeout });
        } catch (e) {
            const status = e?.response?.status;
            const code = e?.response?.data?.code;
            if (status === 409 || status === 404 || code === 1000) break; // 더 이상 취소 레코드 없음
            throw e; // 네트워크/인증 오류는 '취소 없음' 으로 오판하면 안 된다
        }
        if (!rec || !(rec.is_cancel === true || String(rec.is_cancel) === '1' || rec.status === 'cancelled')) break;
        records.push(rec);
    }
    const cancelledTotal = records.reduce((s, r) => s + Math.abs(parseInt(r.amount, 10) || 0), 0);
    // 포스페이에서 실제로 취소된 시각(한국 시각). 부분취소가 여러 번이면 마지막 것이 '전액 취소가 끝난 시각'이다.
    const cancelledAt = records.map((r) => r.cxl_dttm || r.trx_dttm || '').sort().pop() || null;
    return { records, cancelledTotal, cancelledAt };
};

// 거래 취소 (POST /api/v1/transactions/{ord_num}/cancel). amount 생략 시 전액취소.
export const cancelTransaction = async ({ app_key, base = FORSPAY_API_BASE, ord_num, amount } = {}) => {
    const body = {};
    if (amount !== undefined && amount !== null && String(amount).trim() !== '') body.amount = parseInt(amount, 10);
    const { data } = await axios.post(
        `${base}/api/v1/transactions/${encodeURIComponent(ord_num)}/cancel`,
        body,
        { headers: authHeaders(app_key) }
    );
    return data;
};

// ── 결제링크(/payment-links, 2026-12-21 가이드) ────────────────────────────────
//   링크 하나 = 결제 한 건, 원화만, 5분~7일(기본 30분). url 은 **만들 때 한 번만** 온다.
//   결제는 링크의 주문번호(FPLINK…)로 기록되고, 조회·취소는 위 거래 API 를 그대로 쓴다.
//   오류: 1000 없음(또는 기능 꺼짐) · 1001 열린 링크가 아님 · 1003 처리 중(취소는 「손님이 결제 중」) · 951 권한 없음
export const createPaymentLink = async ({
    app_key, base = FORSPAY_API_BASE, amount, item_name, buyer_name, expires_minutes = 30, idempotency_key,
} = {}) => {
    const body = {
        amount: parseInt(amount, 10) || 0,
        item_name: (item_name || '상품').toString().slice(0, 100),
        expires_minutes,
    };
    if (buyer_name) body.buyer_name = String(buyer_name).slice(0, 50);
    const { data } = await axios.post(`${base}/api/v1/payment-links`, body, {
        headers: { ...authHeaders(app_key), 'Idempotency-Key': idempotency_key }, timeout: 15000,
    });
    return data;
};
export const getPaymentLink = async ({ app_key, base = FORSPAY_API_BASE, id, timeout = 8000 } = {}) => {
    const { data } = await axios.get(`${base}/api/v1/payment-links/${Number(id)}`, { headers: authHeaders(app_key), timeout });
    return data;
};
export const listPaymentLinks = async ({ app_key, base = FORSPAY_API_BASE, from, page_size = 100, timeout = 8000 } = {}) => {
    const { data } = await axios.get(`${base}/api/v1/payment-links`, {
        headers: authHeaders(app_key), timeout, params: { page: 1, page_size, ...(from ? { from } : {}) },
    });
    return Array.isArray(data?.content) ? data.content : [];
};
export const cancelPaymentLink = async ({ app_key, base = FORSPAY_API_BASE, id, timeout = 10000 } = {}) => {
    const { data } = await axios.post(`${base}/api/v1/payment-links/${Number(id)}/cancel`, {}, { headers: authHeaders(app_key), timeout });
    return data;
};

// 연결/기능 조회 (GET /api/v1/ping) — 계정별 지원 결제수단(대분류) 확인용
export const getPing = async ({ app_key, base = FORSPAY_API_BASE } = {}) => {
    const { data } = await axios.get(`${base}/api/v1/ping`, { headers: authHeaders(app_key), timeout: 3000 });
    return data;
};

// ping 응답 → { ids: 대분류 배열, sub: { '3': [route…], '5': [foreign_method…] } | null }. 못 읽으면 null.
//   ids : checkout.direct_pg_ui.providers 에 한 번이라도 나온 pg_method_id
//   sub : checkout.sub_methods[대분류].available — 이 가맹점에서 지금 결제 가능한 세부 수단(2026-10-26 신설).
//         disabled(가맹점이 끔)·not_ready(PG 설정 미완료)·unsupported(PG 미지원)로 요청하면 PV433 으로 거절된다.
//         sub_methods 가 없거나 모양이 다르면 null → 세부 수단은 거르지 않는다(대분류만 거른다, 예전 동작).
export const parseAvailability = (data) => {
    const providers = data?.checkout?.direct_pg_ui?.providers;
    if (!providers) return null;
    // 문서는 객체 {"1":[0,5]}, 실서버는 배열 [[0,..],[..]] 로 응답함 → 둘 다 처리
    const lists = Array.isArray(providers) ? providers : Object.values(providers);
    const set = new Set();
    for (const arr of lists) {
        if (Array.isArray(arr)) for (const id of arr) set.add(Number(id));
    }
    if (!set.size) return null;
    let sub = null;
    const sm = data?.checkout?.sub_methods;
    if (sm && typeof sm === 'object') {
        sub = {};
        for (const [k, v] of Object.entries(sm)) {
            if (Array.isArray(v?.available)) sub[String(k)] = v.available.map((x) => (k === '3' ? Number(x) : String(x)));
        }
    }
    // warnings: 포스페이가 「연동에서 고칠 것」으로 알려 주는 목록(예: 꺼진 route). 기록용 — 판단에는 쓰지 않는다.
    const warnings = Array.isArray(data?.warnings) ? data.warnings : [];
    return { ids: Array.from(set), sub, warnings };
};

// 포스페이 결제 거절 코드(PV…) → 손님에게 보일 우리 문구. 모르는 코드는 null(→ 호출측이 일반 문구를 쓴다).
// 포스페이 원문은 손님에게 그대로 보이지 않는다(내부 오류 문구가 섞여 온 적이 있다 — pay.controller 결제시작실패문구 주석).
// 코드 뜻은 포스페이 문서(2026-10-26판) 「결제 거절 코드」 표를 따른다.
export const 거절코드 = (body) => {
    try {
        const m = JSON.stringify(body ?? '').match(/\bPV\d{3,4}\b/);
        return m ? m[0] : null;
    } catch (e) {
        return null;
    }
};
// 문구 원본은 fail-reason.js 한 곳 — 결제창 실패 사유와 같은 이유면 같은 문구(2026-11-11).
export const 거절안내 = (code) => 수단거절안내(code);

export const getAvailability = async ({ app_key, base = FORSPAY_API_BASE } = {}) => {
    if (!app_key || !base || String(base).includes('REPLACE')) return null;
    try {
        return parseAvailability(await getPing({ app_key, base }));
    } catch (e) {
        return null;
    }
};

// 이 계정(App key)이 direct_pg_ui에서 지원하는 pg_method_id 집합(대분류)을 배열로 반환. 실패 시 null(→ 호출측에서 필터 미적용).
export const getAvailableMethodIds = async ({ app_key, base = FORSPAY_API_BASE } = {}) => {
    if (!app_key || !base || String(base).includes('REPLACE')) return null;
    try {
        const data = await getPing({ app_key, base });
        // 문서는 객체 {"1":[0,5]}, 실서버는 배열 [[0,..],[..]] 로 응답함 → 둘 다 처리
        const providers = data?.checkout?.direct_pg_ui?.providers;
        if (!providers) return null;
        const lists = Array.isArray(providers) ? providers : Object.values(providers);
        const set = new Set();
        for (const arr of lists) {
            if (Array.isArray(arr)) for (const id of arr) set.add(Number(id));
        }
        return set.size ? Array.from(set) : null;
    } catch (e) {
        return null;
    }
};

// 웹훅 서명 검증 (선택) — sign_key 설정 시.
//   signature = SHA256("sign_key=" + sign_key + "&timestamp=" + timestamp + "&mid=" + mid)
export const verifyWebhookSignature = ({ sign_key, timestamp, mid, signature } = {}) => {
    if (!sign_key || !signature) return false;
    const raw = `sign_key=${sign_key}&timestamp=${timestamp}&mid=${mid}`;
    const expected = crypto.createHash('sha256').update(raw).digest('hex');
    const a = Buffer.from(expected);
    const b = Buffer.from(String(signature));
    if (a.length !== b.length) return false; // 길이 불일치 시 timingSafeEqual 예외 방지
    return crypto.timingSafeEqual(a, b);
};

export default {
    FORSPAY_API_BASE,
    createSession,
    getLaunch,
    getTransaction,
    getCancelRecords,
    cancelTransaction,
    getPing,
    getAvailableMethodIds,
    verifyWebhookSignature,
};
