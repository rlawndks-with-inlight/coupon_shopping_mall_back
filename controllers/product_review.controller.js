'use strict';
import { checkIsManagerUrl } from "../utils.js/function.js";
import { deleteQuery, hasColumn, insertQuery, updateQuery } from "../utils.js/query-util.js";
import { checkDns, checkLevel, isItemBrandIdSameDnsId, lowLevelException, response, 서버오류문구 } from "../utils.js/util.js";
import 'dotenv/config';
import logger from "../utils.js/winston/index.js";
import { readPool, writePool } from "../config/db-pool.js";
import { redisClient } from "../config/redis-client.js";
import { decField } from "../utils.js/crypto-util.js";
import { blindIndex, decField as decPii } from "../utils.js/pii.js";
import { orderPasswordCandidates } from "../utils.js/order-password.js";
import {
    reviewSettings, maskWriter, maskGuestName, parseImages, imagesOf, isAddonLine, optionTextOf,
    orderTimes, reviewState, invalidateReviewCache,
    allowsRecipient, unverifiedSql, visibleExtraSql, ratedExtraSql, invoiceDigits,
} from "../utils.js/review-policy.js";

// 상품후기.
//
// 2026-09-14 다시 켜면서 바뀐 것(설계 문서 §4·§6):
//   · 후기는 '산 상품 한 줄'(transaction_orders, order_id)에 붙는다. 줄당 1건. 서버가 구매·시점·기한을 다시 판정한다.
//   · 별점은 정수 1~5. 사진은 우리 Cloudinary 주소만, 최대 5장(images JSON). 제목은 받지 않는다.
//   · 목록은 숨김(is_hidden) 제외, BEST 먼저, 정렬 latest|high|low|helpful, 사진만 필터.
//   · 작성자는 마스킹(ho***). 실명·아이디는 관리자 화면에서만.
//   · 관리자: 전 상품 목록(manage)·답글(reply)·숨김(hide)·BEST(best).
// 이 파일이 새 컬럼을 요구한다(migrations/2026-09-14_product_reviews_v2.sql). 컬럼이 없으면 쓰기는 막고 읽기는 옛 모양으로 돈다.

const table_name = 'product_reviews';

// 별점은 정수 1~5 다. 화면은 별 다섯 개라 그 밖의 값이 나올 수 없지만, 요청은 화면을 안 거쳐도 보낼 수 있다.
// [확인 2026-08-28] 운영 API 로 -5 가 그대로 저장됐다. 음수·소수·6 이상은 평균을 망가뜨린다.
// ⚠ 문구는 사전에서 글자 그대로 찾으므로 조립하지 말 것.
const 별점검사 = (scope) => {
    const v = String(scope ?? '').trim();
    if (!/^\d+$/.test(v)) return '별점은 1~5 사이로 입력해 주세요.';
    const n = parseInt(v, 10);
    return (n < 1 || n > 5) ? '별점은 1~5 사이로 입력해 주세요.' : null;
};

const v2Ready = async () => (await hasColumn(table_name, 'order_id')) && (await hasColumn(table_name, 'is_hidden'));
// 마이그레이션 ⑤(2026-12-02_product_reviews_scope.sql) — 받은 분 후기·누구나 쓰기·나중 구매 확인·숨긴 시각.
const scopeReady = async () => (await v2Ready()) && (await hasColumn(table_name, 'write_via')) && (await hasColumn(table_name, 'guest_name'));
// 「도움돼요」 표(product_review_votes)가 있나. 마이그레이션 ③ 전엔 버튼이 준비 중이라고 답한다.
let votesTable = null;
const votesReady = async () => {
    if (votesTable !== null) return votesTable;
    try {
        const [rows] = await readPool.query(`SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='product_review_votes' LIMIT 1`);
        votesTable = rows.length > 0;
    } catch (e) { return false; } // 일시 오류를 '없음'으로 굳히지 않는다
    return votesTable;
};

const brandRow = async (id) => {
    const [[row]] = await readPool.query(`SELECT id, parent_id, setting_obj FROM brands WHERE id=? LIMIT 1`, [Number(id) || 0]);
    return row;
};

// 손님 화면으로 나가는 모양. 실명·아이디·전화는 여기서 걸러진다.
const shapePublic = (row, settings, { manager = false } = {}) => {
    const created = row?.created_at ? new Date(row.created_at).getTime() : 0;
    const out = {
        id: row.id, product_id: row.product_id, order_id: row.order_id ?? null, user_id: row.user_id,
        scope: Number(row.scope) || 0, content: row.content ?? '', images: imagesOf(row),
        option_text: row.option_text ?? '', created_at: row.created_at, updated_at: row.updated_at,
        // 비회원 후기(user_id<=0)는 작성 때 가려 둔 주문자 이름(guest_name)을 쓴다.
        writer: Number(row.user_id) > 0 ? maskWriter(row.nickname || row.user_name) : (row.guest_name || '구매자'),
        is_guest: Number(row.user_id) > 0 ? 0 : 1,
        // 「구매 확인」 = 이 몰에서 결제된 주문 줄과 이어진 후기(구매자·받은 분·나중 확인 모두). 손님 화면엔 이것 하나만 보인다.
        verified: row.order_id ? 1 : 0,
        reply_content: row.reply_content ?? null, replied_at: row.replied_at ?? null,
        helpful_count: Number(row.helpful_count) || 0, is_best: Number(row.is_best) || 0, is_hidden: Number(row.is_hidden) || 0,
        hidden_reason: row.hidden_reason ?? null,
        editable_until: created && settings ? new Date(created + settings.edit_days * 86400000) : null,
    };
    if (manager) {
        out.writer_name = Number(row.user_id) > 0 ? decField(row.writer_name) : `${row.guest_name || '구매자'} (비회원)`;
        out.user_name = Number(row.user_id) > 0 ? row.user_name : '비회원 주문';
        out.product_name = row.product_name;
        out.product_img = row.product_img;
        out.ord_num = row.ord_num;
        out.report_count = Number(row.report_count) || 0;
        // 확인 경로 — 관리자만 본다(이의 제기·겹침 확인용).
        out.write_via = row.write_via ?? null;
        out.verified_via = row.verified_via ?? null;
        out.verified_at = row.verified_at ?? null;
        out.hidden_at = row.hidden_at ?? null;
        out.via_label = viaLabel(row);
        if (row.write_via === 'recipient') out.writer_name = `${row.guest_name || '받은 분'} (받은 분)`;
    }
    return out;
};

// 관리자 화면의 「확인 경로」 글자.
const viaLabel = (row) => {
    if (row?.write_via === 'recipient') return '받은 분(송장 확인)';
    if (row?.write_via === 'open') {
        if (!row?.order_id) return '확인 안 됨';
        return { member: '작성 후 확인됨(회원 주문)', guest: '작성 후 확인됨(비회원 주문)', recipient: '작성 후 확인됨(받은 상품)' }[row?.verified_via] || '작성 후 확인됨';
    }
    if (!row?.order_id) return '예전 후기';
    return Number(row?.user_id) > 0 ? '구매자(회원)' : '구매자(비회원)';
};

// 새 경로(받은 분·누구나 쓰기)의 별점·본문·사진 검사. 통과하면 저장할 칸들을 돌려준다.
const 본문검사 = (settings, { scope, content, images }) => {
    const 별점잘못 = 별점검사(scope);
    if (별점잘못) return { error: 별점잘못 };
    const text = String(content ?? '').replace(/\r\n/g, '\n').trim();
    if ([...text].length < settings.min_length) return { error: "후기가 너무 짧습니다. 조금 더 적어 주세요." };
    if ([...text].length > settings.max_length) return { error: "후기는 1,000자 이내로 입력해 주세요." };
    let imgs = settings.allow_photo ? parseImages(images, 99) : [];
    if (imgs.length > settings.max_images) return { error: "사진은 최대 5장까지 올릴 수 있습니다." };
    imgs = imgs.slice(0, settings.max_images);
    return { fields: { scope: parseInt(scope, 10), content: text, images: JSON.stringify(imgs), content_img: imgs[0] ?? null, profile_img: null, title: null } };
};

// ── 받은 분 본인 확인 ─────────────────────────────────────────────────────
// 송장번호(상자에 붙은 송장) + 받은 분 휴대폰 번호. 받은 분 전화는 암호화돼 있어(PII) 송장으로 좁힌 뒤 풀어서 비교한다.
// 송장은 배송지(주문 한 건)마다 따로라 「여러 곳으로 배송」도 배송지별로 확인된다.
const recipientCred = (req) => {
    const b = req.body ?? {};
    const r = (b.recipient && typeof b.recipient === 'object') ? b.recipient : {};
    return {
        invoice: String(r.invoice ?? b['recipient[invoice]'] ?? '').trim(),
        phone: String(r.phone ?? b['recipient[phone]'] ?? '').trim(),
    };
};
const 숫자만 = (v) => String(v ?? '').replace(/[^0-9]/g, '');
const recipientTrxIds = async (brandId, { invoice, phone }) => {
    const inv = invoiceDigits(invoice);
    const ph = 숫자만(phone);
    if (!brandId || inv.length < 8 || ph.length < 9) return [];
    const [rows] = await readPool.query(
        `SELECT id, receiver_phone FROM transactions
          WHERE brand_id=? AND is_delete=0 AND invoice_num<>''
            AND REPLACE(REPLACE(REPLACE(invoice_num,'-',''),' ',''),'.','')=?
          ORDER BY id DESC LIMIT 20`, [brandId, inv]);
    return rows.filter((r) => 숫자만(decPii(r.receiver_phone)) === ph).map((r) => Number(r.id));
};
const recipientOwnedReview = async (decode_dns, reviewId, req) => {
    const brandId = Number(decode_dns?.id) || 0;
    if (!reviewId || !brandId) return { error: '리뷰를 찾을 수 없습니다.' };
    if (!(await scopeReady())) return { error: '후기 기능 준비 중입니다.' };
    const [[row]] = await readPool.query(`SELECT * FROM ${table_name} WHERE id=? LIMIT 1`, [reviewId]);
    if (!row || Number(row.is_delete) === 1 || Number(row.brand_id) !== brandId || row.write_via !== 'recipient') return { error: '리뷰를 찾을 수 없습니다.' };
    const ids = await recipientTrxIds(brandId, recipientCred(req));
    if (!ids.includes(Number(row.trans_id))) return { error: '송장번호와 휴대폰 번호를 다시 확인해 주세요.' };
    return row;
};

const 사진있음조건 = (v2) => v2
    ? `((${table_name}.images IS NOT NULL AND ${table_name}.images<>'' AND ${table_name}.images<>'[]') OR (${table_name}.content_img IS NOT NULL AND ${table_name}.content_img<>'') OR (${table_name}.profile_img IS NOT NULL AND ${table_name}.profile_img<>''))`
    : `((${table_name}.content_img IS NOT NULL AND ${table_name}.content_img<>'') OR (${table_name}.profile_img IS NOT NULL AND ${table_name}.profile_img<>''))`;

// 주문 줄 + 주문 한 벌. 작성·판정에 쓴다.
const orderLine = async (order_id, brandId) => {
    const [[row]] = await readPool.query(
        `SELECT o.id AS order_id, o.trans_id, o.product_id, o.order_name, o.order_count, o.cancel_count, o.order_groups,
                t.id, t.user_id, t.brand_id, t.trx_status, t.is_cancel, t.is_cancel_trans, t.is_delete, t.updated_at, t.ord_num
           FROM transaction_orders o JOIN transactions t ON t.id=o.trans_id
          WHERE o.id=? AND t.brand_id=? LIMIT 1`, [Number(order_id) || 0, brandId]);
    return row;
};

// ── 비회원 본인 확인 ─────────────────────────────────────────────────────
// 비회원 주문조회(transaction.controller get, buyer_phone 경로)와 같은 대조: 전화번호(숫자만 또는 블라인드 인덱스)
// + 주문비밀번호(해시/옛 평문 후보) + 이 몰 + 비회원 주문(user_id<=0). 비밀번호는 매 요청 몸통으로 받는다
// (비회원 주문취소와 같은 방식 — 세션을 만들지 않는다). 주소창·로그에 남지 않게 GET 을 쓰지 않는다.
// 화면의 apiManager 는 multipart 폼으로 보내 'guest[buyer_phone]' 같은 평평한 이름이 된다(multer 는 대괄호를 풀지 않는다).
// JSON 으로 부르는 쪽은 { guest: { buyer_phone, password } } 객체다. 두 모양을 다 받는다.
const guestCred = (req) => {
    const b = req.body ?? {};
    const g = (b.guest && typeof b.guest === 'object') ? b.guest : {};
    return {
        phone: String(g.buyer_phone ?? b['guest[buyer_phone]'] ?? '').trim(),
        password: String(g.password ?? b['guest[password]'] ?? ''),
    };
};
const guestTrxIds = async (brandId, { phone, password }) => {
    const digits = String(phone).replace(/[^0-9]/g, '');
    if (!brandId || digits.length < 9 || !password) return [];
    const pw = orderPasswordCandidates(password);
    if (!pw.length) return [];
    const [rows] = await readPool.query(
        `SELECT id FROM transactions
          WHERE (REPLACE(REPLACE(REPLACE(buyer_phone,'-',''),' ',''),'.','') = ? OR buyer_phone_idx = ?)
            AND password IN (${pw.map(() => '?').join(',')}) AND brand_id=? AND is_cancel=0 AND is_delete=0
            AND (user_id IS NULL OR user_id<=0)
          ORDER BY id DESC LIMIT 50`,
        [digits, blindIndex(phone), ...pw, brandId]);
    return rows.map((r) => Number(r.id));
};
const guestReady = async () => (await v2Ready()) && (await hasColumn(table_name, 'guest_name'));

// 비회원 수정·삭제 대상 확인: 그 후기가 이 몰의 비회원 후기이고, 몸통의 전화번호+비밀번호로 그 주문이 확인될 것.
const guestOwnedReview = async (decode_dns, reviewId, req) => {
    const brandId = Number(decode_dns?.id) || 0;
    if (!reviewId || !brandId) return { error: '리뷰를 찾을 수 없습니다.' };
    if (!(await guestReady())) return { error: '후기 기능 준비 중입니다.' };
    const [[row]] = await readPool.query(`SELECT * FROM ${table_name} WHERE id=? LIMIT 1`, [reviewId]);
    // 받은 분이 쓴 후기는 주문자(비회원)라도 고치거나 지울 수 없다 — 같은 주문이라도 쓴 사람이 다르다.
    if (!row || Number(row.is_delete) === 1 || Number(row.brand_id) !== brandId || Number(row.user_id) > 0 || row.write_via === 'recipient') return { error: '리뷰를 찾을 수 없습니다.' };
    const ids = await guestTrxIds(brandId, guestCred(req));
    if (!ids.includes(Number(row.trans_id))) return { error: '주문 정보를 확인할 수 없습니다. 전화번호와 주문 비밀번호를 다시 확인해 주세요.' };
    return row;
};

// 주문 줄들 → 후기 판정(회원 writable 과 비회원 guestWritable 이 같이 쓴다)
const judgeLines = async ({ brand, brandId, userId, lines, guest = false, recipient = false }) => {
    const orderIds = lines.map((l) => l.order_id);
    let existingByOrder = new Map();
    const scopeCols = await scopeReady();
    if (orderIds.length) {
        const [ex] = await readPool.query(
            `SELECT id, order_id, user_id, is_delete, is_hidden, hidden_reason, rewrite_count, scope, content, images, content_img, profile_img, created_at
                    ${scopeCols ? ', write_via, hidden_at' : ''}
               FROM ${table_name} WHERE brand_id=? AND order_id IN (?)`,
            [brandId, orderIds]);
        existingByOrder = new Map(ex.map((r) => [Number(r.order_id), r]));
    }
    const settings = reviewSettings(brand);
    const timesByTrx = new Map();
    const out = [];
    for (const l of lines) {
        if (isAddonLine(l.order_groups)) continue; // 추가상품 줄은 후기 대상이 아니다
        const trx = { id: l.trans_id, user_id: l.user_id, trx_status: l.trx_status, is_cancel: l.is_cancel, is_cancel_trans: l.is_cancel_trans, updated_at: l.updated_at };
        if (!timesByTrx.has(l.trans_id)) timesByTrx.set(l.trans_id, await orderTimes(trx));
        const existing = existingByOrder.get(Number(l.order_id));
        const st = await reviewState({ brand, userId, line: l, trx, existing, times: timesByTrx.get(l.trans_id), guest, recipient });
        const alive = st.review && Number(st.review.is_delete) === 0;
        // 한 줄에 후기는 1건이고 먼저 쓴 사람 것이다. 그 후기를 쓴 사람이 지금 묻는 사람이 아니면 내용·수정은 주지 않는다.
        //   회원: user_id 가 같아야 / 비회원 주문자: 비회원 후기이면서 받은 분 후기가 아니어야 / 받은 분: 받은 분 후기여야
        const 쓴사람같음 = alive && (recipient
            ? st.review.write_via === 'recipient'
            : guest
                ? Number(st.review.user_id) <= 0 && st.review.write_via !== 'recipient'
                : Number(st.review.user_id) === Number(userId));
        if (alive && !쓴사람같음) { st.state = 'taken'; st.reason = '이 주문에는 이미 다른 분이 후기를 썼습니다.'; }
        const row = {
            order_id: l.order_id, trans_id: l.trans_id, ord_num: l.ord_num, product_id: l.product_id,
            product_name: l.product_name || l.order_name, product_img: l.product_img,
            option_text: optionTextOf(l.order_groups), ordered_at: l.ordered_at, trx_status: l.trx_status,
            state: st.state, reason: st.reason ?? null, deadline: st.deadline ? new Date(st.deadline) : null,
            review_id: 쓴사람같음 ? st.review.id : null,
            review_hidden: 쓴사람같음 && Number(st.review.is_hidden) === 1 ? (st.review.hidden_reason || '숨김') : null,
            review_hidden_at: 쓴사람같음 && Number(st.review.is_hidden) === 1 ? (st.review.hidden_at ?? null) : null,
        };
        // 비회원·받은 분은 상품 화면에서 '내 후기'를 알아볼 수 없다 — 그 자리에서 고치고 지우도록 내용을 같이 준다.
        if ((guest || recipient) && 쓴사람같음) {
            const created = st.review.created_at ? new Date(st.review.created_at).getTime() : 0;
            row.review = {
                id: st.review.id, scope: Number(st.review.scope) || 0, content: st.review.content ?? '',
                images: imagesOf(st.review), option_text: row.option_text,
                editable_until: created ? new Date(created + settings.edit_days * 86400000) : null,
            };
        }
        out.push(row);
    }
    return out;
};

const LINE_SELECT = `SELECT o.id AS order_id, o.trans_id, o.product_id, o.order_name, o.order_count, o.cancel_count, o.order_groups,
                            t.trx_status, t.is_cancel, t.is_cancel_trans, t.updated_at, t.ord_num, t.user_id, t.created_at AS ordered_at,
                            p.product_name, p.product_img
                       FROM transaction_orders o
                       JOIN transactions t ON t.id=o.trans_id
                       LEFT JOIN products p ON p.id=o.product_id`;

const productReviewCtrl = {

    // 손님 목록. ?product_id&page&page_size&sort=latest|high|low|helpful&photo_only=1
    list: async (req, res, next) => {
        try {
            const decode_user = checkLevel(req.cookies.token, 0, res);
            const decode_dns = checkDns(req.cookies.dns);
            const { product_id } = req.query;
            const page = Math.max(1, parseInt(req.query.page, 10) || 1);
            const page_size = Math.min(50, Math.max(1, parseInt(req.query.page_size, 10) || 10));
            const sort = ['latest', 'high', 'low', 'helpful'].includes(req.query.sort) ? req.query.sort : 'latest';
            const photo_only = String(req.query.photo_only ?? '') === '1';

            const brandId = decode_dns?.id ?? 0;
            const productIdNum = parseInt(product_id, 10) || 0;
            if (!brandId || !productIdNum) {
                return response(req, res, -400, "brand_id 또는 product_id가 올바르지 않습니다.", false);
            }
            const v2 = await v2Ready();
            const level = decode_user?.level ?? 0;
            const is_manager = (await checkIsManagerUrl(req)) && level >= 10;
            const settings = reviewSettings(decode_dns);

            // 내가 누른 「도움돼요」 표시. 목록 캐시는 손님 공통이므로 캐시된 뒤에 사람별로 합친다.
            // 내 후기 중 숨김 처리된 것(my_hidden)도 여기서 붙인다 — 숨김도 삭제로 보므로(전자상거래법 제21조의4)
            // 작성자에게 사유와 이의 제기 방법을 알린다. 문자·메일 수단이 없어 화면 안내로 알린다.
            const withVoted = async (d0) => {
                const me = Number(decode_user?.id) || 0;
                let d = d0;
                if (me > 0 && v2) {
                    const [mh] = await readPool.query(
                        `SELECT id, hidden_reason${(await scopeReady()) ? ', hidden_at' : ''} FROM ${table_name}
                          WHERE brand_id=? AND product_id=? AND user_id=? AND is_delete=0 AND is_hidden=1 ORDER BY id DESC LIMIT 5`,
                        [brandId, productIdNum, me]);
                    if (mh.length) d = { ...d, my_hidden: mh.map((x) => ({ id: x.id, reason: x.hidden_reason || '숨김', hidden_at: x.hidden_at ?? null })) };
                }
                if (!(me > 0) || !settings.use_helpful || !(await votesReady())) return d;
                const ids = (d?.content ?? []).map((x) => x.id).filter(Boolean);
                if (!ids.length) return d;
                const [vs] = await readPool.query(`SELECT review_id FROM product_review_votes WHERE user_id=? AND review_id IN (?)`, [me, ids]);
                const mine = new Set(vs.map((v) => Number(v.review_id)));
                return { ...d, content: d.content.map((x) => ({ ...x, voted: mine.has(Number(x.id)) ? 1 : 0 })) };
            };
            const canUseCache = !!redisClient?.isOpen && level < 10;
            const cacheKey = canUseCache ? `product_reviews:list:${brandId}:${productIdNum}:${JSON.stringify({ page, page_size, sort, photo_only })}` : null;
            if (cacheKey) {
                try {
                    const cached = await redisClient.get(cacheKey);
                    if (cached) return response(req, res, 100, "success(cache)", await withVoted(JSON.parse(cached)));
                } catch (e) { logger.error(`[review] 캐시 읽기 실패: ${e?.message || e}`); }
            }

            let where = ` WHERE ${table_name}.brand_id=? AND ${table_name}.product_id=? AND ${table_name}.is_delete=0 `;
            const params = [brandId, productIdNum];
            if (v2) where += ` AND ${table_name}.is_hidden=0 `;
            // 누구나 쓰기(③)가 아닌 몰은 확인 안 된 후기를 보이지 않는다(③에서 바꾼 몰에 남은 글).
            where += visibleExtraSql(settings, table_name, await scopeReady());
            if (photo_only) where += ` AND ${사진있음조건(v2)} `;

            const orderBy = {
                latest: `${table_name}.id DESC`,
                high: `${table_name}.scope DESC, ${table_name}.id DESC`,
                low: `${table_name}.scope ASC, ${table_name}.id DESC`,
                helpful: v2 ? `${table_name}.helpful_count DESC, ${table_name}.id DESC` : `${table_name}.id DESC`,
            }[sort];
            const best = v2 ? `${table_name}.is_best DESC, ` : '';

            const [[{ total }]] = await readPool.query(`SELECT COUNT(*) AS total FROM ${table_name} ${where}`, params);
            const [rows] = await readPool.query(
                `SELECT ${table_name}.*, users.nickname, users.user_name ${is_manager ? ', users.name AS writer_name' : ''}
                   FROM ${table_name} LEFT JOIN users ON ${table_name}.user_id=users.id
                   ${where} ORDER BY ${best}${orderBy} LIMIT ?, ?`,
                [...params, (page - 1) * page_size, page_size]);

            const data = {
                total: Number(total) || 0, page, page_size, sort, photo_only,
                content: rows.map((r) => shapePublic(r, settings, { manager: is_manager })),
            };
            if (cacheKey) {
                try { await redisClient.set(cacheKey, JSON.stringify(data), { EX: 60 }); } catch (e) { /* 캐시는 곁가지 */ }
            }
            return response(req, res, 100, "success", await withVoted(data));
        } catch (err) {
            logger.error(JSON.stringify(err?.response?.data || err?.message || err));
            return response(req, res, -200, 서버오류문구(err), false);
        }
    },

    // 요약: 평균·건수·별점 분포·사진 후기 수·사진 몇 장. 5분 캐시.
    summary: async (req, res, next) => {
        try {
            const decode_dns = checkDns(req.cookies.dns);
            const brandId = decode_dns?.id ?? 0;
            const productIdNum = parseInt(req.query.product_id, 10) || 0;
            if (!brandId || !productIdNum) {
                return response(req, res, -400, "brand_id 또는 product_id가 올바르지 않습니다.", false);
            }
            const settings = reviewSettings(decode_dns);
            const cacheKey = redisClient?.isOpen ? `product_reviews:summary:${brandId}:${productIdNum}` : null;
            if (cacheKey) {
                try {
                    const cached = await redisClient.get(cacheKey);
                    if (cached) return response(req, res, 100, "success(cache)", JSON.parse(cached));
                } catch (e) { /* 캐시는 곁가지 */ }
            }
            const v2 = await v2Ready();
            const sc = await scopeReady();
            const visible = ` ${table_name}.brand_id=? AND ${table_name}.product_id=? AND ${table_name}.is_delete=0 ${v2 ? `AND ${table_name}.is_hidden=0` : ''} `
                + visibleExtraSql(settings, table_name, sc);
            // 별점 평균·분포는 확인된 후기만(③에서 확인 안 된 후기는 목록에만 보인다 — 2026-12-02 결정).
            const [dist] = await readPool.query(
                `SELECT scope, COUNT(*) AS n FROM ${table_name} WHERE ${visible} ${ratedExtraSql(table_name, sc)} GROUP BY scope`, [brandId, productIdNum]);
            const [[allCount]] = await readPool.query(`SELECT COUNT(*) AS n FROM ${table_name} WHERE ${visible}`, [brandId, productIdNum]);
            const [[photo]] = await readPool.query(
                `SELECT COUNT(*) AS n FROM ${table_name} WHERE ${visible} AND ${사진있음조건(v2)}`, [brandId, productIdNum]);
            const [photoRows] = await readPool.query(
                `SELECT id, ${v2 ? 'images,' : ''} content_img, profile_img FROM ${table_name} WHERE ${visible} AND ${사진있음조건(v2)} ORDER BY ${v2 ? 'is_best DESC,' : ''} id DESC LIMIT 12`,
                [brandId, productIdNum]);

            const distribution = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
            let count = 0, sum = 0;
            for (const d of dist) {
                const s = Math.min(5, Math.max(1, Number(d.scope) || 0));
                distribution[s] += Number(d.n) || 0;
                count += Number(d.n) || 0;
                sum += s * (Number(d.n) || 0);
            }
            const photos = [];
            for (const r of photoRows) {
                for (const u of imagesOf(r)) { if (photos.length < 8 && !photos.find((p) => p.url === u)) photos.push({ url: u, review_id: r.id }); }
                if (photos.length >= 8) break;
            }
            const data = {
                enabled: settings.enabled,
                // count = 보이는 후기 전부, rated_count = 별점 평균에 들어간 후기(③에서만 다를 수 있다)
                count: Math.max(count, Number(allCount?.n) || 0), rated_count: count,
                avg: count ? Math.round((sum / count) * 10) / 10 : 0, distribution,
                photo_count: Number(photo?.n) || 0, photos,
                settings: { allow_photo: settings.allow_photo, min_length: settings.min_length, max_length: settings.max_length, max_images: settings.max_images, notice: settings.notice, edit_days: settings.edit_days, window_days: settings.window_days, scope: settings.scope },
            };
            if (cacheKey) { try { await redisClient.set(cacheKey, JSON.stringify(data), { EX: 300 }); } catch (e) { /* */ } }
            return response(req, res, 100, "success", data);
        } catch (err) {
            logger.error(JSON.stringify(err?.response?.data || err?.message || err));
            return response(req, res, -200, 서버오류문구(err), false);
        }
    },

    // 내 주문 줄마다 '쓸 수 있나'. 주문내역의 버튼과 상품 상세의 「후기 쓰기」가 이걸 본다.
    // ?product_id 를 주면 그 상품 줄만. 로그인 전이면 빈 목록(오류 아님 — 화면이 로그인 안내를 낸다).
    writable: async (req, res, next) => {
        try {
            const decode_user = checkLevel(req.cookies.token, 0, res);
            const decode_dns = checkDns(req.cookies.dns);
            const brandId = decode_dns?.id ?? 0;
            const userId = Number(decode_user?.id) || 0;
            const productIdNum = parseInt(req.query.product_id, 10) || 0;
            const settings = reviewSettings(decode_dns);
            if (!brandId || !userId || !settings.enabled || !(await v2Ready())) {
                return response(req, res, 100, "success", { enabled: settings.enabled, logged_in: userId > 0, lines: [], writable_count: 0 });
            }
            const params = [brandId, userId];
            let sql = `${LINE_SELECT} WHERE t.brand_id=? AND t.user_id=? AND t.is_delete=0 AND t.trx_status IN (15,20,25) `;
            if (productIdNum) { sql += ` AND o.product_id=? `; params.push(productIdNum); }
            sql += ` ORDER BY o.id DESC LIMIT 200`;
            const [lines] = await readPool.query(sql, params);
            const out = await judgeLines({ brand: decode_dns, brandId, userId, lines });
            return response(req, res, 100, "success", {
                enabled: true, logged_in: true, lines: out,
                writable_count: out.filter((x) => x.state === 'writable').length,
            });
        } catch (err) {
            logger.error(JSON.stringify(err?.response?.data || err?.message || err));
            return response(req, res, -200, 서버오류문구(err), false);
        }
    },

    get: async (req, res, next) => {
        try {
            const decode_user = checkLevel(req.cookies.token, 0, res);
            const decode_dns = checkDns(req.cookies.dns);
            const reviewId = parseInt(req.params.id, 10) || 0;
            if (!reviewId) return response(req, res, -400, "리뷰 id가 올바르지 않습니다.", false);
            const [[row]] = await readPool.query(
                `SELECT ${table_name}.*, users.nickname, users.user_name FROM ${table_name} LEFT JOIN users ON ${table_name}.user_id=users.id WHERE ${table_name}.id=?`, [reviewId]);
            if (!row) return response(req, res, -404, "리뷰를 찾을 수 없습니다.", false);
            if (!isItemBrandIdSameDnsId(decode_dns, row)) return lowLevelException(req, res);
            const level = decode_user?.level ?? 0;
            const own = Number(row.user_id) === Number(decode_user?.id);
            // 숨김·삭제된 후기는 본인·관리자만 본다.
            if ((Number(row.is_delete) === 1 || Number(row.is_hidden) === 1) && !(own || level >= 10)) {
                return response(req, res, -404, "리뷰를 찾을 수 없습니다.", false);
            }
            return response(req, res, 100, "success", shapePublic(row, reviewSettings(decode_dns), { manager: level >= 10 }));
        } catch (err) {
            logger.error(JSON.stringify(err?.response?.data || err?.message || err));
            return response(req, res, -200, 서버오류문구(err), false);
        }
    },

    // 작성. { order_id, scope, content, images: JSON 배열 문자열 }
    create: async (req, res, next) => {
        try {
            const decode_user = checkLevel(req.cookies.token, 0, res);
            const decode_dns = checkDns(req.cookies.dns);
            const brandId = Number(decode_dns?.id) || 0;
            const userId = Number(decode_user?.id) || 0;
            if (!brandId) return response(req, res, -400, "brand_id 또는 product_id가 올바르지 않습니다.", false);
            // 후기는 로그인한 본인 이름으로만. body 의 user_id·brand_id 는 쓰지 않는다(명의 도용 방지).
            if (!(userId > 0)) return lowLevelException(req, res);
            if (Number(decode_user?.level) >= 10) return response(req, res, -100, "구매한 회원만 후기를 쓸 수 있습니다.", false);
            if (!(await v2Ready())) return response(req, res, -100, "후기 기능 준비 중입니다.", false);

            const brand = await brandRow(brandId);
            const settings = reviewSettings(brand);
            if (!settings.enabled) return response(req, res, -100, "후기 기능을 사용하지 않는 몰입니다.", false);

            const { order_id, scope, content, images } = req.body;
            const line = await orderLine(order_id, brandId);
            if (!line) return response(req, res, -100, "주문 정보를 찾을 수 없습니다.", false);
            const [[existing]] = await readPool.query(
                `SELECT id, is_delete, is_hidden, rewrite_count FROM ${table_name} WHERE order_id=? LIMIT 1`, [line.order_id]);
            const st = await reviewState({ brand, userId, line, trx: line, existing });
            if (!st.ok) return response(req, res, -100, st.reason, false);
            const sc = await scopeReady();
            // 누구나 쓰기로 이미 쓴 후기가 있으면 새로 쓰지 않고 그 후기에 구매 확인을 붙인다(1인 1상품 1건).
            if (sc) {
                const [[openRow]] = await readPool.query(
                    `SELECT id FROM ${table_name} WHERE brand_id=? AND product_id=? AND user_id=? AND is_delete=0 AND ${unverifiedSql(table_name)} LIMIT 1`,
                    [brandId, line.product_id, userId]);
                if (openRow) return response(req, res, -100, "이미 쓰신 후기가 있습니다. 그 후기에서 「구매 확인하기」를 눌러 주세요.", false);
            }

            const 별점잘못 = 별점검사(scope);
            if (별점잘못) return response(req, res, -100, 별점잘못, false);
            const text = String(content ?? '').replace(/\r\n/g, '\n').trim();
            if ([...text].length < settings.min_length) return response(req, res, -100, "후기가 너무 짧습니다. 조금 더 적어 주세요.", false);
            if ([...text].length > settings.max_length) return response(req, res, -100, "후기는 1,000자 이내로 입력해 주세요.", false);
            let imgs = settings.allow_photo ? parseImages(images, 99) : [];
            if (imgs.length > settings.max_images) return response(req, res, -100, "사진은 최대 5장까지 올릴 수 있습니다.", false);
            imgs = imgs.slice(0, settings.max_images);

            const [[product]] = await readPool.query(`SELECT id FROM products WHERE id=? AND brand_id=? AND is_delete=0 LIMIT 1`, [line.product_id, brandId]);
            if (!product) return response(req, res, -100, "상품을 찾을 수 없습니다.", false);

            const fields = {
                scope: parseInt(scope, 10), content: text,
                images: JSON.stringify(imgs), content_img: imgs[0] ?? null, profile_img: null, title: null,
                option_text: optionTextOf(line.order_groups),
            };
            let id;
            if (existing) {
                // 삭제 뒤 같은 줄에 다시 쓰는 경우(1회). 같은 행을 되살린다 — order_id 가 UNIQUE 라 새 행을 못 만든다.
                // 지운 사람이 받은 분이었을 수도 있으니 작성자·경로를 이번 사람으로 다시 적는다.
                await writePool.query(
                    `UPDATE ${table_name} SET scope=?, content=?, images=?, content_img=?, profile_img=NULL, title=NULL, option_text=?, user_id=?,
                            ${sc ? 'write_via=NULL, verified_via=NULL, verified_at=NULL, hidden_at=NULL, guest_name=NULL,' : ''}
                            is_delete=0, is_hidden=0, hidden_reason=NULL, reply_content=NULL, reply_user_id=NULL, replied_at=NULL,
                            helpful_count=0, report_count=0, is_best=0, rewrite_count=rewrite_count+1, created_at=NOW(), updated_at=NOW()
                      WHERE id=?`,
                    [fields.scope, fields.content, fields.images, fields.content_img, fields.option_text, userId, existing.id]);
                id = existing.id;
            } else {
                const result = await insertQuery(table_name, {
                    brand_id: brandId, product_id: line.product_id, trans_id: line.trans_id, order_id: line.order_id, user_id: userId,
                    ...fields,
                });
                id = result?.insertId;
            }
            await invalidateReviewCache(brandId, line.product_id, id);
            return response(req, res, 100, "success", { id });
        } catch (err) {
            if (err?.code === 'ER_DUP_ENTRY') return response(req, res, -100, "이미 후기를 작성한 주문입니다.", false);
            logger.error(JSON.stringify(err?.response?.data || err?.message || err));
            return response(req, res, -200, 서버오류문구(err), false);
        }
    },

    // 수정. 본인만, 작성 후 edit_days 안에. 별점·본문·사진.
    update: async (req, res, next) => {
        try {
            const decode_user = checkLevel(req.cookies.token, 0, res);
            const decode_dns = checkDns(req.cookies.dns);
            const reviewId = parseInt(req.body.id ?? req.params.id, 10) || 0;
            if (!reviewId) return response(req, res, -400, "리뷰 id가 올바르지 않습니다.", false);
            const [[row]] = await readPool.query(`SELECT * FROM ${table_name} WHERE id=?`, [reviewId]);
            if (!row || Number(row.is_delete) === 1) return response(req, res, -404, "리뷰를 찾을 수 없습니다.", false);
            if (!isItemBrandIdSameDnsId(decode_dns, row)) return lowLevelException(req, res);
            const userId = Number(decode_user?.id) || 0;
            if (!(userId > 0) || Number(row.user_id) !== userId) return lowLevelException(req, res);

            const settings = reviewSettings(await brandRow(row.brand_id));
            const created = row.created_at ? new Date(row.created_at).getTime() : 0;
            if (Date.now() > created + settings.edit_days * 86400000) return response(req, res, -100, "후기 수정 기간이 지났습니다.", false);

            const { scope, content, images } = req.body;
            const obj = {};
            if (scope !== undefined && scope !== null && String(scope) !== '') {
                const 별점잘못 = 별점검사(scope);
                if (별점잘못) return response(req, res, -100, 별점잘못, false);
                obj.scope = parseInt(scope, 10);
            }
            if (content !== undefined) {
                const text = String(content ?? '').replace(/\r\n/g, '\n').trim();
                if ([...text].length < settings.min_length) return response(req, res, -100, "후기가 너무 짧습니다. 조금 더 적어 주세요.", false);
                if ([...text].length > settings.max_length) return response(req, res, -100, "후기는 1,000자 이내로 입력해 주세요.", false);
                obj.content = text;
            }
            if (images !== undefined && (await hasColumn(table_name, 'images'))) {
                let imgs = settings.allow_photo ? parseImages(images, 99) : [];
                if (imgs.length > settings.max_images) return response(req, res, -100, "사진은 최대 5장까지 올릴 수 있습니다.", false);
                imgs = imgs.slice(0, settings.max_images);
                obj.images = JSON.stringify(imgs);
                obj.content_img = imgs[0] ?? null;
                obj.profile_img = null;
            }
            if (Object.keys(obj).length) await updateQuery(table_name, obj, reviewId);
            await invalidateReviewCache(row.brand_id, row.product_id, reviewId);
            return response(req, res, 100, "success", {});
        } catch (err) {
            logger.error(JSON.stringify(err?.response?.data || err?.message || err));
            return response(req, res, -200, 서버오류문구(err), false);
        }
    },

    // 삭제(소프트). 본인 또는 플랫폼 관리자(레벨>=50, 같은 브랜드).
    // 2026-12-02: 가맹점 관리자(10~49)는 지우지 못하고 「숨기기(사유 선택)」만 한다 — 전자상거래법 제21조의4 는
    // 숨김과 삭제를 같이 보고 사유를 작성자에게 알리게 하는데, 삭제는 사유를 받지 않아 작성자에게 그냥 사라져 보였다.
    remove: async (req, res, next) => {
        try {
            const decode_user = checkLevel(req.cookies.token, 0, res);
            const decode_dns = checkDns(req.cookies.dns);
            const reviewId = parseInt(req.params.id, 10) || 0;
            if (!reviewId) return response(req, res, -400, "리뷰 id가 올바르지 않습니다.", false);
            const [[row]] = await readPool.query(`SELECT id, brand_id, product_id, user_id FROM ${table_name} WHERE id=?`, [reviewId]);
            if (!row) return response(req, res, -404, "리뷰를 찾을 수 없습니다.", false);
            if (!isItemBrandIdSameDnsId(decode_dns, row)) return lowLevelException(req, res);
            const loginUserId = Number(decode_user?.id) || 0;
            const loginLevel = Number(decode_user?.level) || 0;
            if (loginLevel >= 10 && loginLevel < 50 && !(loginUserId > 0 && Number(row.user_id) === loginUserId)) {
                return response(req, res, -100, "후기는 삭제 대신 숨기기(사유 선택)로 내려 주세요.", false);
            }
            if (!(loginLevel >= 50 || (loginUserId > 0 && Number(row.user_id) === loginUserId))) return lowLevelException(req, res);
            await deleteQuery(table_name, { id: reviewId });
            await invalidateReviewCache(row.brand_id, row.product_id, reviewId);
            return response(req, res, 100, "success", {});
        } catch (err) {
            logger.error(JSON.stringify(err?.response?.data || err?.message || err));
            return response(req, res, -200, 서버오류문구(err), false);
        }
    },

    // ── 비회원 구매자 ─────────────────────────────────────────────────────
    // 모두 몸통에 guest: { buyer_phone, password } 를 받는다. 비회원 주문조회 화면이 방금 조회에 쓴 값을 그대로 보낸다.

    // 비회원 주문 줄마다 '쓸 수 있나' + 이미 쓴 후기 내용.
    guestWritable: async (req, res, next) => {
        try {
            const decode_dns = checkDns(req.cookies.dns);
            const brandId = Number(decode_dns?.id) || 0;
            const settings = reviewSettings(decode_dns);
            if (!brandId || !settings.enabled || !settings.allow_guest || !(await guestReady())) {
                return response(req, res, 100, "success", { enabled: !!(settings.enabled && settings.allow_guest), lines: [], writable_count: 0 });
            }
            const ids = await guestTrxIds(brandId, guestCred(req));
            if (!ids.length) return response(req, res, 100, "success", { enabled: true, lines: [], writable_count: 0 });
            const [lines] = await readPool.query(
                `${LINE_SELECT} WHERE t.brand_id=? AND t.id IN (?) AND t.trx_status IN (15,20,25) ORDER BY o.id DESC LIMIT 200`, [brandId, ids]);
            const out = await judgeLines({ brand: decode_dns, brandId, userId: 0, lines, guest: true });
            return response(req, res, 100, "success", { enabled: true, lines: out, writable_count: out.filter((x) => x.state === 'writable').length });
        } catch (err) {
            logger.error(JSON.stringify(err?.response?.data || err?.message || err));
            return response(req, res, -200, 서버오류문구(err), false);
        }
    },

    // 비회원 작성. { guest, order_id, scope, content, images }
    guestCreate: async (req, res, next) => {
        try {
            const decode_dns = checkDns(req.cookies.dns);
            const brandId = Number(decode_dns?.id) || 0;
            if (!brandId) return response(req, res, -400, "brand_id 또는 product_id가 올바르지 않습니다.", false);
            if (!(await guestReady())) return response(req, res, -100, "후기 기능 준비 중입니다.", false);
            const brand = await brandRow(brandId);
            const settings = reviewSettings(brand);
            if (!settings.enabled) return response(req, res, -100, "후기 기능을 사용하지 않는 몰입니다.", false);
            if (!settings.allow_guest) return response(req, res, -100, "이 몰은 회원 구매자만 후기를 받습니다.", false);

            const { order_id, scope, content, images } = req.body;
            const line = await orderLine(order_id, brandId);
            if (!line) return response(req, res, -100, "주문 정보를 찾을 수 없습니다.", false);
            const ids = await guestTrxIds(brandId, guestCred(req));
            if (!ids.includes(Number(line.trans_id))) return response(req, res, -100, "주문 정보를 확인할 수 없습니다. 전화번호와 주문 비밀번호를 다시 확인해 주세요.", false);
            const [[existing]] = await readPool.query(
                `SELECT id, is_delete, is_hidden, rewrite_count FROM ${table_name} WHERE order_id=? LIMIT 1`, [line.order_id]);
            const st = await reviewState({ brand, userId: 0, line, trx: line, existing, guest: true });
            if (!st.ok) return response(req, res, -100, st.reason, false);

            const 별점잘못 = 별점검사(scope);
            if (별점잘못) return response(req, res, -100, 별점잘못, false);
            const text = String(content ?? '').replace(/\r\n/g, '\n').trim();
            if ([...text].length < settings.min_length) return response(req, res, -100, "후기가 너무 짧습니다. 조금 더 적어 주세요.", false);
            if ([...text].length > settings.max_length) return response(req, res, -100, "후기는 1,000자 이내로 입력해 주세요.", false);
            let imgs = settings.allow_photo ? parseImages(images, 99) : [];
            if (imgs.length > settings.max_images) return response(req, res, -100, "사진은 최대 5장까지 올릴 수 있습니다.", false);
            imgs = imgs.slice(0, settings.max_images);
            const [[product]] = await readPool.query(`SELECT id FROM products WHERE id=? AND brand_id=? AND is_delete=0 LIMIT 1`, [line.product_id, brandId]);
            if (!product) return response(req, res, -100, "상품을 찾을 수 없습니다.", false);

            // 주문자 이름은 암호화돼 있다 — 작성 때 한 번 풀어 가린 모양만 후기에 적는다(목록마다 풀지 않게).
            const [[buyer]] = await readPool.query(`SELECT buyer_name FROM transactions WHERE id=? LIMIT 1`, [line.trans_id]);
            const guestName = maskGuestName(decPii(buyer?.buyer_name));
            const fields = {
                scope: parseInt(scope, 10), content: text,
                images: JSON.stringify(imgs), content_img: imgs[0] ?? null, profile_img: null, title: null,
                option_text: optionTextOf(line.order_groups), guest_name: guestName,
            };
            let id;
            if (existing) {
                const sc = await scopeReady();
                await writePool.query(
                    `UPDATE ${table_name} SET scope=?, content=?, images=?, content_img=?, profile_img=NULL, title=NULL, option_text=?, guest_name=?, user_id=0,
                            ${sc ? 'write_via=NULL, verified_via=NULL, verified_at=NULL, hidden_at=NULL,' : ''}
                            is_delete=0, is_hidden=0, hidden_reason=NULL, reply_content=NULL, reply_user_id=NULL, replied_at=NULL,
                            helpful_count=0, report_count=0, is_best=0, rewrite_count=rewrite_count+1, created_at=NOW(), updated_at=NOW()
                      WHERE id=?`,
                    [fields.scope, fields.content, fields.images, fields.content_img, fields.option_text, guestName, existing.id]);
                id = existing.id;
            } else {
                const result = await insertQuery(table_name, {
                    brand_id: brandId, product_id: line.product_id, trans_id: line.trans_id, order_id: line.order_id, user_id: 0,
                    ...fields,
                });
                id = result?.insertId;
            }
            await invalidateReviewCache(brandId, line.product_id, id);
            return response(req, res, 100, "success", { id });
        } catch (err) {
            if (err?.code === 'ER_DUP_ENTRY') return response(req, res, -100, "이미 후기를 작성한 주문입니다.", false);
            logger.error(JSON.stringify(err?.response?.data || err?.message || err));
            return response(req, res, -200, 서버오류문구(err), false);
        }
    },

    // 비회원 수정. { guest, scope, content, images } — 작성 후 edit_days 안에.
    guestUpdate: async (req, res, next) => {
        try {
            const decode_dns = checkDns(req.cookies.dns);
            const reviewId = parseInt(req.params.id, 10) || 0;
            const row = await guestOwnedReview(decode_dns, reviewId, req);
            if (row?.error) return response(req, res, -100, row.error, false);
            const settings = reviewSettings(await brandRow(row.brand_id));
            const created = row.created_at ? new Date(row.created_at).getTime() : 0;
            if (Date.now() > created + settings.edit_days * 86400000) return response(req, res, -100, "후기 수정 기간이 지났습니다.", false);
            const { scope, content, images } = req.body;
            const obj = {};
            if (scope !== undefined && scope !== null && String(scope) !== '') {
                const 별점잘못 = 별점검사(scope);
                if (별점잘못) return response(req, res, -100, 별점잘못, false);
                obj.scope = parseInt(scope, 10);
            }
            if (content !== undefined) {
                const text = String(content ?? '').replace(/\r\n/g, '\n').trim();
                if ([...text].length < settings.min_length) return response(req, res, -100, "후기가 너무 짧습니다. 조금 더 적어 주세요.", false);
                if ([...text].length > settings.max_length) return response(req, res, -100, "후기는 1,000자 이내로 입력해 주세요.", false);
                obj.content = text;
            }
            if (images !== undefined) {
                let imgs = settings.allow_photo ? parseImages(images, 99) : [];
                if (imgs.length > settings.max_images) return response(req, res, -100, "사진은 최대 5장까지 올릴 수 있습니다.", false);
                imgs = imgs.slice(0, settings.max_images);
                obj.images = JSON.stringify(imgs); obj.content_img = imgs[0] ?? null; obj.profile_img = null;
            }
            if (Object.keys(obj).length) await updateQuery(table_name, obj, reviewId);
            await invalidateReviewCache(row.brand_id, row.product_id, reviewId);
            return response(req, res, 100, "success", {});
        } catch (err) {
            logger.error(JSON.stringify(err?.response?.data || err?.message || err));
            return response(req, res, -200, 서버오류문구(err), false);
        }
    },

    // 비회원 삭제(소프트). { guest }
    guestRemove: async (req, res, next) => {
        try {
            const decode_dns = checkDns(req.cookies.dns);
            const reviewId = parseInt(req.params.id, 10) || 0;
            const row = await guestOwnedReview(decode_dns, reviewId, req);
            if (row?.error) return response(req, res, -100, row.error, false);
            await deleteQuery(table_name, { id: reviewId });
            await invalidateReviewCache(row.brand_id, row.product_id, reviewId);
            return response(req, res, 100, "success", {});
        } catch (err) {
            logger.error(JSON.stringify(err?.response?.data || err?.message || err));
            return response(req, res, -200, 서버오류문구(err), false);
        }
    },

    // ── 받은 분(송장번호 + 받은 분 휴대폰) ───────────────────────────────────
    // ②구매자+받은 분 · ③누구나 몰에서만. 받은 분 후기는 user_id=0, write_via='recipient', 작성자 표시는 받은 분 이름을 가린 모양.
    // 상품 화면의 「받은 상품 후기 쓰기」 창이 부른다. 받은 분은 상품 화면에서 '내 후기'를 알아볼 수 없어 같은 창에서 고치고 지운다.

    // 이 상품의 받은 주문 줄과 작성 가능 여부. { product_id, recipient: { invoice, phone } }
    recipientWritable: async (req, res, next) => {
        try {
            const decode_dns = checkDns(req.cookies.dns);
            const brandId = Number(decode_dns?.id) || 0;
            const settings = reviewSettings(decode_dns);
            const productIdNum = parseInt(req.body?.product_id, 10) || 0;
            if (!brandId || !settings.enabled || !allowsRecipient(settings) || !(await scopeReady())) {
                return response(req, res, -100, "이 몰은 구매한 손님만 후기를 받습니다.", false);
            }
            const ids = await recipientTrxIds(brandId, recipientCred(req));
            if (!ids.length) return response(req, res, -100, "송장번호와 휴대폰 번호를 다시 확인해 주세요.", false);
            let sql = `${LINE_SELECT} WHERE t.brand_id=? AND t.id IN (?) AND t.trx_status IN (15,20,25) `;
            const params = [brandId, ids];
            if (productIdNum) { sql += ` AND o.product_id=? `; params.push(productIdNum); }
            const [lines] = await readPool.query(sql + ` ORDER BY o.id DESC LIMIT 50`, params);
            const out = await judgeLines({ brand: decode_dns, brandId, userId: 0, lines, recipient: true });
            if (!out.length) return response(req, res, -100, "이 송장으로 받은 주문에 이 상품이 없습니다.", false);
            return response(req, res, 100, "success", { lines: out, writable_count: out.filter((x) => x.state === 'writable').length });
        } catch (err) {
            logger.error(JSON.stringify(err?.response?.data || err?.message || err));
            return response(req, res, -200, 서버오류문구(err), false);
        }
    },

    // 받은 분 작성. { recipient, order_id, scope, content, images }
    recipientCreate: async (req, res, next) => {
        try {
            const decode_dns = checkDns(req.cookies.dns);
            const brandId = Number(decode_dns?.id) || 0;
            if (!brandId) return response(req, res, -400, "brand_id 또는 product_id가 올바르지 않습니다.", false);
            if (!(await scopeReady())) return response(req, res, -100, "후기 기능 준비 중입니다.", false);
            const brand = await brandRow(brandId);
            const settings = reviewSettings(brand);
            if (!settings.enabled) return response(req, res, -100, "후기 기능을 사용하지 않는 몰입니다.", false);
            if (!allowsRecipient(settings)) return response(req, res, -100, "이 몰은 구매한 손님만 후기를 받습니다.", false);

            const line = await orderLine(req.body?.order_id, brandId);
            if (!line) return response(req, res, -100, "주문 정보를 찾을 수 없습니다.", false);
            const ids = await recipientTrxIds(brandId, recipientCred(req));
            if (!ids.includes(Number(line.trans_id))) return response(req, res, -100, "송장번호와 휴대폰 번호를 다시 확인해 주세요.", false);
            const [[existing]] = await readPool.query(
                `SELECT id, is_delete, is_hidden, rewrite_count FROM ${table_name} WHERE order_id=? LIMIT 1`, [line.order_id]);
            const st = await reviewState({ brand, userId: 0, line, trx: line, existing, recipient: true });
            if (!st.ok) return response(req, res, -100, st.state === 'written' ? '이 주문에는 이미 후기가 있습니다.' : st.reason, false);
            const chk = 본문검사(settings, req.body ?? {});
            if (chk.error) return response(req, res, -100, chk.error, false);
            const [[product]] = await readPool.query(`SELECT id FROM products WHERE id=? AND brand_id=? AND is_delete=0 LIMIT 1`, [line.product_id, brandId]);
            if (!product) return response(req, res, -100, "상품을 찾을 수 없습니다.", false);

            // 받은 분 이름도 암호화돼 있다 — 작성 때 한 번 풀어 가린 모양만 적는다.
            const [[trx]] = await readPool.query(`SELECT receiver FROM transactions WHERE id=? LIMIT 1`, [line.trans_id]);
            const guestName = maskGuestName(decPii(trx?.receiver));
            const fields = { ...chk.fields, option_text: optionTextOf(line.order_groups), guest_name: guestName };
            let id;
            if (existing) {
                await writePool.query(
                    `UPDATE ${table_name} SET scope=?, content=?, images=?, content_img=?, profile_img=NULL, title=NULL, option_text=?, guest_name=?, user_id=0,
                            write_via='recipient', verified_via=NULL, verified_at=NULL, hidden_at=NULL,
                            is_delete=0, is_hidden=0, hidden_reason=NULL, reply_content=NULL, reply_user_id=NULL, replied_at=NULL,
                            helpful_count=0, report_count=0, is_best=0, rewrite_count=rewrite_count+1, created_at=NOW(), updated_at=NOW()
                      WHERE id=?`,
                    [fields.scope, fields.content, fields.images, fields.content_img, fields.option_text, guestName, existing.id]);
                id = existing.id;
            } else {
                const result = await insertQuery(table_name, {
                    brand_id: brandId, product_id: line.product_id, trans_id: line.trans_id, order_id: line.order_id, user_id: 0,
                    write_via: 'recipient', ...fields,
                });
                id = result?.insertId;
            }
            await invalidateReviewCache(brandId, line.product_id, id);
            return response(req, res, 100, "success", { id });
        } catch (err) {
            if (err?.code === 'ER_DUP_ENTRY') return response(req, res, -100, "이 주문에는 이미 후기가 있습니다.", false);
            logger.error(JSON.stringify(err?.response?.data || err?.message || err));
            return response(req, res, -200, 서버오류문구(err), false);
        }
    },

    // 받은 분 수정. { recipient, scope, content, images }
    recipientUpdate: async (req, res, next) => {
        try {
            const decode_dns = checkDns(req.cookies.dns);
            const reviewId = parseInt(req.params.id, 10) || 0;
            const row = await recipientOwnedReview(decode_dns, reviewId, req);
            if (row?.error) return response(req, res, -100, row.error, false);
            const settings = reviewSettings(await brandRow(row.brand_id));
            const created = row.created_at ? new Date(row.created_at).getTime() : 0;
            if (Date.now() > created + settings.edit_days * 86400000) return response(req, res, -100, "후기 수정 기간이 지났습니다.", false);
            const chk = 본문검사(settings, { scope: req.body?.scope ?? row.scope, content: req.body?.content ?? row.content, images: req.body?.images ?? row.images });
            if (chk.error) return response(req, res, -100, chk.error, false);
            const { scope, content, images, content_img } = chk.fields;
            await updateQuery(table_name, { scope, content, images, content_img, profile_img: null }, reviewId);
            await invalidateReviewCache(row.brand_id, row.product_id, reviewId);
            return response(req, res, 100, "success", {});
        } catch (err) {
            logger.error(JSON.stringify(err?.response?.data || err?.message || err));
            return response(req, res, -200, 서버오류문구(err), false);
        }
    },

    // 받은 분 삭제(소프트). { recipient }
    recipientRemove: async (req, res, next) => {
        try {
            const decode_dns = checkDns(req.cookies.dns);
            const reviewId = parseInt(req.params.id, 10) || 0;
            const row = await recipientOwnedReview(decode_dns, reviewId, req);
            if (row?.error) return response(req, res, -100, row.error, false);
            await deleteQuery(table_name, { id: reviewId });
            await invalidateReviewCache(row.brand_id, row.product_id, reviewId);
            return response(req, res, 100, "success", {});
        } catch (err) {
            logger.error(JSON.stringify(err?.response?.data || err?.message || err));
            return response(req, res, -200, 서버오류문구(err), false);
        }
    },

    // ── 누구나 쓰기(③) ───────────────────────────────────────────────────
    // 로그인한 회원이 주문 없이 쓴다. 「구매 확인」 표시 없이 목록에만 보이고, 별점 평균·분포·BEST 에서 빠진다.
    // 한 사람이 한 상품에 1건. 나중에 구매 확인(verify)하면 그 주문 줄에 붙는다.
    // { product_id, scope, content, images }
    openCreate: async (req, res, next) => {
        try {
            const decode_user = checkLevel(req.cookies.token, 0, res);
            const decode_dns = checkDns(req.cookies.dns);
            const brandId = Number(decode_dns?.id) || 0;
            const userId = Number(decode_user?.id) || 0;
            if (!brandId) return response(req, res, -400, "brand_id 또는 product_id가 올바르지 않습니다.", false);
            if (!(userId > 0)) return response(req, res, -100, "로그인을 해주세요.", false);
            if (Number(decode_user?.level) >= 10) return response(req, res, -100, "관리자 계정으로는 후기를 쓸 수 없습니다.", false);
            if (!(await scopeReady())) return response(req, res, -100, "후기 기능 준비 중입니다.", false);
            const brand = await brandRow(brandId);
            const settings = reviewSettings(brand);
            if (!settings.enabled) return response(req, res, -100, "후기 기능을 사용하지 않는 몰입니다.", false);
            if (settings.scope !== 'open') return response(req, res, -100, "이 몰은 구매한 손님만 후기를 받습니다.", false);
            const productIdNum = parseInt(req.body?.product_id, 10) || 0;
            const [[product]] = await readPool.query(`SELECT id FROM products WHERE id=? AND brand_id=? AND is_delete=0 LIMIT 1`, [productIdNum, brandId]);
            if (!product) return response(req, res, -100, "상품을 찾을 수 없습니다.", false);
            const [[mine]] = await readPool.query(
                `SELECT id FROM ${table_name} WHERE brand_id=? AND product_id=? AND user_id=? AND is_delete=0 LIMIT 1`, [brandId, productIdNum, userId]);
            if (mine) return response(req, res, -100, "이미 이 상품에 후기를 쓰셨습니다.", false);
            const chk = 본문검사(settings, req.body ?? {});
            if (chk.error) return response(req, res, -100, chk.error, false);
            const result = await insertQuery(table_name, {
                brand_id: brandId, product_id: productIdNum, trans_id: 0, order_id: null, user_id: userId,
                write_via: 'open', option_text: null, ...chk.fields,
            });
            const id = result?.insertId;
            if (!id) return response(req, res, -100, "후기를 저장하지 못했습니다. 다시 시도해 주세요.", false);
            await invalidateReviewCache(brandId, productIdNum, id);
            return response(req, res, 100, "success", { id });
        } catch (err) {
            logger.error(JSON.stringify(err?.response?.data || err?.message || err));
            return response(req, res, -200, 서버오류문구(err), false);
        }
    },

    // 나중 구매 확인. 누구나 쓰기로 쓴 내 후기를 이 상품을 사거나 받은 주문 줄에 붙인다.
    // { method: 'member' | 'guest' | 'recipient', guest?: { buyer_phone, password }, recipient?: { invoice, phone } }
    // 붙일 수 있는 줄 = 지금 그 길로 후기를 쓸 수 있는 줄(받은 뒤·기한 안·취소 아님·그 줄에 후기 없음).
    verify: async (req, res, next) => {
        try {
            const decode_user = checkLevel(req.cookies.token, 0, res);
            const decode_dns = checkDns(req.cookies.dns);
            const brandId = Number(decode_dns?.id) || 0;
            const userId = Number(decode_user?.id) || 0;
            const reviewId = parseInt(req.params.id, 10) || 0;
            if (!(userId > 0)) return response(req, res, -100, "로그인을 해주세요.", false);
            if (!(await scopeReady())) return response(req, res, -100, "후기 기능 준비 중입니다.", false);
            const [[row]] = await readPool.query(`SELECT * FROM ${table_name} WHERE id=? LIMIT 1`, [reviewId]);
            if (!row || Number(row.is_delete) === 1 || Number(row.brand_id) !== brandId || Number(row.user_id) !== userId) return response(req, res, -404, "리뷰를 찾을 수 없습니다.", false);
            if (row.order_id) return response(req, res, -100, "이미 구매 확인된 후기입니다.", false);
            if (row.write_via !== 'open') return response(req, res, -404, "리뷰를 찾을 수 없습니다.", false);
            const brand = await brandRow(brandId);
            const settings = reviewSettings(brand);
            if (!settings.enabled) return response(req, res, -100, "후기 기능을 사용하지 않는 몰입니다.", false);

            const method = ['member', 'guest', 'recipient'].includes(req.body?.method) ? req.body.method : 'member';
            let ids = [];
            if (method === 'member') {
                const [r] = await readPool.query(`SELECT id FROM transactions WHERE brand_id=? AND user_id=? AND is_delete=0 ORDER BY id DESC LIMIT 200`, [brandId, userId]);
                ids = r.map((x) => Number(x.id));
            } else if (method === 'guest') {
                if (!settings.allow_guest) return response(req, res, -100, "이 몰은 회원 구매자만 후기를 받습니다.", false);
                ids = await guestTrxIds(brandId, guestCred(req));
            } else {
                if (!allowsRecipient(settings)) return response(req, res, -100, "이 몰은 구매한 손님만 후기를 받습니다.", false);
                ids = await recipientTrxIds(brandId, recipientCred(req));
            }
            const 못찾음 = { member: "이 상품을 구매한 주문을 찾지 못했습니다.", guest: "주문 정보를 확인할 수 없습니다. 전화번호와 주문 비밀번호를 다시 확인해 주세요.", recipient: "송장번호와 휴대폰 번호를 다시 확인해 주세요." }[method];
            if (!ids.length) return response(req, res, -100, 못찾음, false);
            const [lines] = await readPool.query(
                `${LINE_SELECT} WHERE t.brand_id=? AND t.id IN (?) AND o.product_id=? AND t.trx_status IN (15,20,25) ORDER BY o.id DESC LIMIT 50`,
                [brandId, ids, row.product_id]);
            if (!lines.length) return response(req, res, -100, "이 상품을 구매한 주문을 찾지 못했습니다.", false);
            const judged = await judgeLines({ brand, brandId, userId: method === 'member' ? userId : 0, lines, guest: method === 'guest', recipient: method === 'recipient' });
            // 그 줄에 지운 후기 행이 남아 있으면(UNIQUE) 붙일 수 없다 — 빈 줄만 고른다.
            const [taken] = await readPool.query(`SELECT order_id FROM ${table_name} WHERE order_id IN (?)`, [judged.map((x) => x.order_id).concat([0])]);
            const 쓴줄 = new Set(taken.map((x) => Number(x.order_id)));
            const pick = judged.find((x) => x.state === 'writable' && !쓴줄.has(Number(x.order_id)));
            if (!pick) {
                const why = judged.find((x) => x.state !== 'writable')?.reason;
                return response(req, res, -100, why || "이 주문으로는 구매 확인을 할 수 없습니다.", false);
            }
            const line = lines.find((l) => Number(l.order_id) === Number(pick.order_id));
            const [u] = await writePool.query(
                `UPDATE ${table_name} SET order_id=?, trans_id=?, option_text=?, verified_via=?, verified_at=NOW() WHERE id=? AND order_id IS NULL AND is_delete=0`,
                [pick.order_id, pick.trans_id, optionTextOf(line?.order_groups), method, reviewId]);
            if (!(u?.affectedRows > 0)) return response(req, res, -100, "이 주문으로는 구매 확인을 할 수 없습니다.", false);
            await invalidateReviewCache(brandId, row.product_id, reviewId);
            return response(req, res, 100, "success", { order_id: pick.order_id });
        } catch (err) {
            if (err?.code === 'ER_DUP_ENTRY') return response(req, res, -100, "이 주문에는 이미 후기가 있습니다.", false);
            logger.error(JSON.stringify(err?.response?.data || err?.message || err));
            return response(req, res, -200, 서버오류문구(err), false);
        }
    },

    // ── 관리자 ────────────────────────────────────────────────────────────

    // 전 상품 후기 목록. ?page&page_size&scope&has_photo=1&no_reply=1&hidden=1|0&is_best=1&search&s_dt&e_dt&product_id
    manage: async (req, res, next) => {
        try {
            const decode_user = checkLevel(req.cookies.token, 10, res);
            const decode_dns = checkDns(req.cookies.dns);
            if (!decode_user) return lowLevelException(req, res);
            const brandId = decode_dns?.id ?? 0;
            if (!brandId) return response(req, res, -400, "brand_id 또는 product_id가 올바르지 않습니다.", false);
            const v2 = await v2Ready();
            const q = req.query;
            const page = Math.max(1, parseInt(q.page, 10) || 1);
            const page_size = Math.min(100, Math.max(1, parseInt(q.page_size, 10) || 20));

            let where = ` WHERE ${table_name}.brand_id=? AND ${table_name}.is_delete=0 `;
            const params = [brandId];
            const scope = parseInt(q.scope, 10);
            if (scope >= 1 && scope <= 5) { where += ` AND ${table_name}.scope=? `; params.push(scope); }
            if (String(q.has_photo) === '1') where += ` AND ${사진있음조건(v2)} `;
            if (v2 && String(q.no_reply) === '1') where += ` AND (${table_name}.reply_content IS NULL OR ${table_name}.reply_content='') `;
            if (v2 && (String(q.hidden) === '1' || String(q.hidden) === '0')) { where += ` AND ${table_name}.is_hidden=? `; params.push(Number(q.hidden)); }
            if (v2 && String(q.is_best) === '1') where += ` AND ${table_name}.is_best=1 `;
            // 확인 경로: unverified=확인 안 됨, recipient=받은 분, later=작성 후 확인됨
            if (await scopeReady()) {
                if (q.via === 'unverified') where += ` AND ${unverifiedSql(table_name)} `;
                if (q.via === 'recipient') where += ` AND ${table_name}.write_via='recipient' `;
                if (q.via === 'later') where += ` AND ${table_name}.write_via='open' AND ${table_name}.order_id IS NOT NULL `;
            }
            const productId = parseInt(q.product_id, 10) || 0;
            if (productId) { where += ` AND ${table_name}.product_id=? `; params.push(productId); }
            const search = String(q.search ?? '').trim();
            if (search) { where += ` AND (products.product_name LIKE ? OR ${table_name}.content LIKE ?) `; params.push(`%${search}%`, `%${search}%`); }
            if (q.s_dt) { where += ` AND ${table_name}.created_at >= ? `; params.push(`${q.s_dt} 00:00:00`); }
            if (q.e_dt) { where += ` AND ${table_name}.created_at <= ? `; params.push(`${q.e_dt} 23:59:59`); }

            const from = ` FROM ${table_name}
                             LEFT JOIN products ON ${table_name}.product_id=products.id
                             LEFT JOIN users ON ${table_name}.user_id=users.id
                             LEFT JOIN transactions ON ${table_name}.trans_id=transactions.id `;
            const [[{ total }]] = await readPool.query(`SELECT COUNT(*) AS total ${from} ${where}`, params);
            const [rows] = await readPool.query(
                `SELECT ${table_name}.*, users.nickname, users.user_name, users.name AS writer_name,
                        products.product_name, products.product_img, transactions.ord_num
                   ${from} ${where} ORDER BY ${table_name}.id DESC LIMIT ?, ?`,
                [...params, (page - 1) * page_size, page_size]);
            const settings = reviewSettings(decode_dns);
            const [[counts]] = v2
                ? await readPool.query(
                    `SELECT SUM(is_hidden=1) AS hidden, SUM(reply_content IS NULL OR reply_content='') AS no_reply, SUM(report_count>0 AND is_hidden=0) AS reported
                       FROM ${table_name} WHERE brand_id=? AND is_delete=0`, [brandId])
                : [[{ hidden: 0, no_reply: 0, reported: 0 }]];
            return response(req, res, 100, "success", {
                total: Number(total) || 0, page, page_size,
                content: rows.map((r) => shapePublic(r, settings, { manager: true })),
                counts: { hidden: Number(counts?.hidden) || 0, no_reply: Number(counts?.no_reply) || 0, reported: Number(counts?.reported) || 0 },
                settings,
            });
        } catch (err) {
            logger.error(JSON.stringify(err?.response?.data || err?.message || err));
            return response(req, res, -200, 서버오류문구(err), false);
        }
    },

    // 판매자 답글. 비우면 답글 삭제.
    reply: async (req, res, next) => {
        try {
            const decode_user = checkLevel(req.cookies.token, 10, res);
            const decode_dns = checkDns(req.cookies.dns);
            if (!decode_user) return lowLevelException(req, res);
            const reviewId = parseInt(req.params.id, 10) || 0;
            const [[row]] = await readPool.query(`SELECT id, brand_id, product_id FROM ${table_name} WHERE id=?`, [reviewId]);
            if (!row) return response(req, res, -404, "리뷰를 찾을 수 없습니다.", false);
            if (!isItemBrandIdSameDnsId(decode_dns, row)) return lowLevelException(req, res);
            if (!(await hasColumn(table_name, 'reply_content'))) return response(req, res, -100, "후기 기능 준비 중입니다.", false);
            const text = String(req.body?.reply_content ?? '').replace(/\r\n/g, '\n').trim().slice(0, 1000);
            if (text) {
                await writePool.query(`UPDATE ${table_name} SET reply_content=?, reply_user_id=?, replied_at=NOW() WHERE id=?`, [text, Number(decode_user.id) || null, reviewId]);
            } else {
                await writePool.query(`UPDATE ${table_name} SET reply_content=NULL, reply_user_id=NULL, replied_at=NULL WHERE id=?`, [reviewId]);
            }
            await invalidateReviewCache(row.brand_id, row.product_id, reviewId);
            return response(req, res, 100, "success", {});
        } catch (err) {
            logger.error(JSON.stringify(err?.response?.data || err?.message || err));
            return response(req, res, -200, 서버오류문구(err), false);
        }
    },

    // 숨길 때 작성자에게 알릴 연락처(관리자, 같은 브랜드). 문자 발송 수단이 없어 가맹점이 직접 연락한다(2026-12-02).
    // 목록 응답에 싣지 않고 숨기기 창을 열 때 한 건씩만 준다(개인정보를 목록 전체에 실어 보내지 않게).
    //   선물받은 분 → 그 주문의 받는 분 휴대폰 / 회원 → 회원 휴대폰 / 비회원 주문자 → 주문자 휴대폰 / 주문 없는 예전 후기 → 없음
    contact: async (req, res, next) => {
        try {
            const decode_user = checkLevel(req.cookies.token, 10, res);
            const decode_dns = checkDns(req.cookies.dns);
            if (!decode_user) return lowLevelException(req, res);
            const reviewId = parseInt(req.params.id, 10) || 0;
            const [[row]] = await readPool.query(`SELECT * FROM ${table_name} WHERE id=?`, [reviewId]);
            if (!row) return response(req, res, -404, "리뷰를 찾을 수 없습니다.", false);
            if (!isItemBrandIdSameDnsId(decode_dns, row)) return lowLevelException(req, res);
            let phone = '', who = '';
            if (row.write_via === 'recipient' && Number(row.trans_id) > 0) {
                const [[t]] = await readPool.query(`SELECT receiver_phone FROM transactions WHERE id=? AND brand_id=?`, [row.trans_id, row.brand_id]);
                phone = decPii(t?.receiver_phone); who = '선물받은 분';
            } else if (Number(row.user_id) > 0) {
                const [[u]] = await readPool.query(`SELECT phone_num FROM users WHERE id=?`, [row.user_id]);
                phone = decPii(u?.phone_num); who = '회원';
            } else if (Number(row.trans_id) > 0) {
                const [[t]] = await readPool.query(`SELECT buyer_phone FROM transactions WHERE id=? AND brand_id=?`, [row.trans_id, row.brand_id]);
                phone = decPii(t?.buyer_phone); who = '비회원 주문자';
            }
            const [[p]] = await readPool.query(`SELECT product_name FROM products WHERE id=?`, [row.product_id]);
            return response(req, res, 100, "success", { phone: String(phone ?? '').trim(), who, product_name: p?.product_name ?? '' });
        } catch (err) {
            logger.error(JSON.stringify(err?.response?.data || err?.message || err));
            return response(req, res, -200, 서버오류문구(err), false);
        }
    },

    // 숨김/해제. { is_hidden: 1|0, hidden_reason }
    hide: async (req, res, next) => {
        try {
            const decode_user = checkLevel(req.cookies.token, 10, res);
            const decode_dns = checkDns(req.cookies.dns);
            if (!decode_user) return lowLevelException(req, res);
            const reviewId = parseInt(req.params.id, 10) || 0;
            const [[row]] = await readPool.query(`SELECT id, brand_id, product_id FROM ${table_name} WHERE id=?`, [reviewId]);
            if (!row) return response(req, res, -404, "리뷰를 찾을 수 없습니다.", false);
            if (!isItemBrandIdSameDnsId(decode_dns, row)) return lowLevelException(req, res);
            if (!(await hasColumn(table_name, 'is_hidden'))) return response(req, res, -100, "후기 기능 준비 중입니다.", false);
            const hidden = Number(req.body?.is_hidden) === 1 ? 1 : 0;
            const reason = hidden ? String(req.body?.hidden_reason ?? '').trim().slice(0, 100) || '관리자 숨김' : null;
            // 숨긴 시각 — 작성자에게 보이는 숨김 안내(사유·이의 제기 방법)가 쓴다.
            const sc = await scopeReady();
            await writePool.query(
                `UPDATE ${table_name} SET is_hidden=?, hidden_reason=?, is_best=IF(?=1, 0, is_best)${sc ? ', hidden_at=IF(?=1, NOW(), NULL)' : ''} WHERE id=?`,
                sc ? [hidden, reason, hidden, hidden, reviewId] : [hidden, reason, hidden, reviewId]);
            await invalidateReviewCache(row.brand_id, row.product_id, reviewId);
            return response(req, res, 100, "success", {});
        } catch (err) {
            logger.error(JSON.stringify(err?.response?.data || err?.message || err));
            return response(req, res, -200, 서버오류문구(err), false);
        }
    },

    // BEST 지정/해제. 상품당 best_max 개까지.
    best: async (req, res, next) => {
        try {
            const decode_user = checkLevel(req.cookies.token, 10, res);
            const decode_dns = checkDns(req.cookies.dns);
            if (!decode_user) return lowLevelException(req, res);
            const reviewId = parseInt(req.params.id, 10) || 0;
            const sc = await scopeReady();
            const [[row]] = await readPool.query(`SELECT id, brand_id, product_id, is_hidden, order_id${sc ? ', write_via' : ''} FROM ${table_name} WHERE id=?`, [reviewId]);
            if (!row) return response(req, res, -404, "리뷰를 찾을 수 없습니다.", false);
            if (!isItemBrandIdSameDnsId(decode_dns, row)) return lowLevelException(req, res);
            if (!(await hasColumn(table_name, 'is_best'))) return response(req, res, -100, "후기 기능 준비 중입니다.", false);
            const on = Number(req.body?.is_best) === 1 ? 1 : 0;
            if (on) {
                if (Number(row.is_hidden) === 1) return response(req, res, -100, "숨긴 후기는 BEST로 지정할 수 없습니다.", false);
                if (row.write_via === 'open' && !row.order_id) return response(req, res, -100, "구매 확인된 후기만 BEST로 지정할 수 있습니다.", false);
                const settings = reviewSettings(await brandRow(row.brand_id));
                const [[{ n }]] = await readPool.query(
                    `SELECT COUNT(*) AS n FROM ${table_name} WHERE product_id=? AND is_delete=0 AND is_hidden=0 AND is_best=1 AND id<>?`, [row.product_id, reviewId]);
                if (Number(n) >= settings.best_max) return response(req, res, -100, "BEST 후기 지정 개수를 넘었습니다.", false);
            }
            await writePool.query(`UPDATE ${table_name} SET is_best=? WHERE id=?`, [on, reviewId]);
            await invalidateReviewCache(row.brand_id, row.product_id, reviewId);
            return response(req, res, 100, "success", {});
        } catch (err) {
            logger.error(JSON.stringify(err?.response?.data || err?.message || err));
            return response(req, res, -200, 서버오류문구(err), false);
        }
    },

    // 「도움돼요」 누르기/취소. 회원만 · 후기당 한 번 · 내 후기엔 못 누름 · 관리자 계정은 못 누름.
    // 건수는 INSERT/DELETE 가 실제로 바뀐 때만 ±1 — 두 번 눌러도, 두 창에서 눌러도 어긋나지 않는다.
    helpful: async (req, res, next) => {
        try {
            const decode_user = checkLevel(req.cookies.token, 0, res);
            const decode_dns = checkDns(req.cookies.dns);
            const userId = Number(decode_user?.id) || 0;
            if (!(userId > 0)) return response(req, res, -100, "로그인을 해주세요.", false);
            if ((decode_user?.level ?? 0) >= 10) return response(req, res, -100, "관리자 계정으로는 누를 수 없습니다.", false);
            const settings = reviewSettings(decode_dns);
            if (!settings.enabled || !settings.use_helpful) return response(req, res, -100, "이 몰에서는 도움돼요를 쓰지 않습니다.", false);
            if (!(await votesReady()) || !(await hasColumn(table_name, 'helpful_count'))) return response(req, res, -100, "후기 기능 준비 중입니다.", false);
            const reviewId = parseInt(req.params.id, 10) || 0;
            const [[row]] = await readPool.query(`SELECT id, brand_id, product_id, user_id, is_delete, is_hidden FROM ${table_name} WHERE id=?`, [reviewId]);
            if (!row || Number(row.is_delete) === 1 || Number(row.is_hidden) === 1) return response(req, res, -404, "리뷰를 찾을 수 없습니다.", false);
            if (!isItemBrandIdSameDnsId(decode_dns, row)) return lowLevelException(req, res);
            if (Number(row.user_id) === userId) return response(req, res, -100, "내 후기에는 누를 수 없습니다.", false);
            const on = Number(req.body?.on) === 1 ? 1 : 0;
            if (on) {
                const [ins] = await writePool.query(`INSERT IGNORE INTO product_review_votes (review_id, user_id, brand_id) VALUES (?, ?, ?)`, [reviewId, userId, row.brand_id]);
                if (ins.affectedRows > 0) await writePool.query(`UPDATE ${table_name} SET helpful_count=helpful_count+1 WHERE id=?`, [reviewId]);
            } else {
                const [del] = await writePool.query(`DELETE FROM product_review_votes WHERE review_id=? AND user_id=?`, [reviewId, userId]);
                if (del.affectedRows > 0) await writePool.query(`UPDATE ${table_name} SET helpful_count=GREATEST(0, helpful_count-1) WHERE id=?`, [reviewId]);
            }
            const [[{ n }]] = await writePool.query(`SELECT helpful_count AS n FROM ${table_name} WHERE id=?`, [reviewId]);
            await invalidateReviewCache(row.brand_id, row.product_id, reviewId);
            return response(req, res, 100, "success", { helpful_count: Number(n) || 0, voted: on });
        } catch (err) {
            logger.error(JSON.stringify(err?.response?.data || err?.message || err));
            return response(req, res, -200, 서버오류문구(err), false);
        }
    },
};

export default productReviewCtrl;
