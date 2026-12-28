'use strict';
import { deleteQuery, getSelectQueryList, insertQuery, updateQuery } from "../utils.js/query-util.js";
import { checkLevel, checkDns, response, createHashedPassword, 서버오류문구 } from "../utils.js/util.js";
import 'dotenv/config';
import logger from "../utils.js/winston/index.js";
import { readPool } from "../config/db-pool.js";
import { 실제취소시각식, 부분환불합 } from "../utils.js/cancel.js";
import { 가맹점매출 } from "../utils.js/merchant-sales.js";
import { sendMail } from "../utils.js/mail.js";
import { seedDefaultBoards } from "../utils.js/seed-boards.js";
import { encForSave, decRow, decRows } from "../utils.js/pii.js";
import { defaultShopObj, defaultBlogObj } from "../utils.js/default-home.js";

// ── ShopGo 브랜드 이메일 템플릿 ─────────────────────────────────────────────
// 다크 헤더(ShopGo 워드마크) + 본문 + 회사정보/면책 푸터로 감싸는 공통 셸.
const MAIL_GREEN = '#9ee54e';
// 이메일 클라이언트 호환을 위해 div가 아닌 table 기반으로 구성.
// (Outlook은 div의 max-width를 무시 → 화면 끝까지 늘어남. 고정폭 600px table로 방지)
// 카드는 좌측 정렬(align="left") 고정폭 600px.
const mailShell = (inner) => `
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f5;border-collapse:collapse">
    <tr><td align="left" style="padding:24px 16px">
      <table role="presentation" width="650" cellpadding="0" cellspacing="0" style="width:650px;max-width:650px;background:#ffffff;border-radius:12px;overflow:hidden;border:1px solid #ececec;border-collapse:separate;font-family:-apple-system,BlinkMacSystemFont,'Malgun Gothic','맑은 고딕',sans-serif;color:#222">
        <tr><td style="background:#141414;padding:18px 30px">
          <span style="font-size:22px;font-weight:800;letter-spacing:-0.5px;color:#ffffff">Shop<span style="color:${MAIL_GREEN}">Go</span></span>
        </td></tr>
        <tr><td style="padding:26px 30px 28px">${inner}</td></tr>
        <tr><td style="padding:20px 30px;background:#fafafa;border-top:1px solid #eee;font-size:12px;color:#999;line-height:1.7">
          <div style="font-weight:700;color:#666">주식회사 우진플랫폼</div>
          <div>서울시 영등포구 여의대방로 67길 11, 5층 에이5-41호(여의도동)</div>
          <div>쇼핑몰 문의 kimin6756@gmail.com &middot; 가맹 및 결제 문의 office@forspay.com</div>
          <div style="margin-top:9px;color:#bbb;font-size:11px">무료 쇼핑몰은 ㈜우진플랫폼이 제공하며, 결제서비스는 ㈜포스페이의 결제 솔루션을 통해 제공됩니다. 상품의 판매, 계약, 배송, 환불, 고객응대 및 쇼핑몰 운영에 관한 모든 책임은 해당 판매자에게 있으며, 양사는 플랫폼 및 결제서비스 제공자로서 거래의 당사자가 아닙니다.</div>
        </td></tr>
      </table>
    </td></tr>
  </table>`;
const mailRow = (k, v) => `<tr><td style="padding:11px 18px 11px 20px;color:#9a9aa2;white-space:nowrap;vertical-align:top;font-size:13px;border-bottom:1px solid #f0f0f0;width:120px">${k}</td><td style="padding:11px 20px 11px 0;color:#222;font-weight:600;font-size:13px;border-bottom:1px solid #f0f0f0;word-break:break-all">${v || '-'}</td></tr>`;
// 신청자가 적은 글을 메일 HTML 에 그대로 넣지 않게(업종 칸부터 적용).
const 글로 = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const mailBox = (rows) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#fafafa;border:1px solid #eee;border-radius:10px;border-collapse:separate">${rows}</table>`;

// 운영사(마스터) 수신용 — 새 신청 알림
const buildApplicationMailHtml = (obj) => mailShell(`
  <div style="font-size:20px;font-weight:800;color:#191919;letter-spacing:-0.4px">새 가맹점 신청이 접수되었습니다</div>
  <div style="font-size:13px;color:#8a8a90;margin:7px 0 18px">아래 내용으로 신규 가맹점 신청이 접수되었습니다.</div>
  ${mailBox(
    mailRow('사업자명', `<b>${obj.business_name}</b>`) +
    mailRow('사업자번호', obj.business_number) +
    mailRow('통신판매업신고번호', obj.mail_order_number) +
    mailRow('업종', 글로(obj.business_type)) +
    mailRow('대표자', `${obj.ceo_name} / ${obj.ceo_phone} / ${obj.ceo_email || '-'}`) +
    mailRow('담당자', `${obj.manager_name} / ${obj.manager_phone} / ${obj.manager_email || '-'}`) +
    mailRow('고객센터', obj.cs_phone) +
    mailRow('영업추천인', obj.referrer_name) +
    mailRow('희망 URL', obj.desired_slug) +
    mailRow('프레임', frameLabel(obj.selected_frame))
  )}
`);

// 신청자(대표자/담당자) 수신용 — 접수 확인
const buildApplicantReceiptHtml = (obj, shopUrl) => mailShell(`
  <h2 style="margin:0 0 8px;font-size:19px">무료쇼핑몰 가맹점 신청이 접수되었습니다.</h2>
  <p style="margin:0 0 22px;font-size:14px;color:#555;line-height:1.75">
    ShopGo 무료쇼핑몰을 신청해 주셔서 진심으로 감사드립니다.<br>
    신청 내용을 확인 후 <b>포스페이 담당자가 순차적으로 서비스 상담</b>을 진행해 드리겠습니다.<br>
    상담 완료 후 <b>관리자(Admin) 계정 및 운영 매뉴얼</b>을 제공해 드릴 예정입니다.<br>
    앞으로 성공적인 온라인 비즈니스 운영을 위해 최선을 다해 지원하겠습니다.
  </p>
  ${mailBox(
    mailRow('사업자명', `<b>${obj.business_name}</b>`) +
    mailRow('사업자번호', obj.business_number) +
    mailRow('통신판매업신고번호', obj.mail_order_number) +
    mailRow('업종', 글로(obj.business_type)) +
    mailRow('대표자', `${obj.ceo_name} / ${obj.ceo_phone}`) +
    mailRow('담당자', `${obj.manager_name} / ${obj.manager_phone}`) +
    mailRow('고객센터', obj.cs_phone) +
    mailRow('희망 URL', shopUrl || obj.desired_slug) +
    mailRow('프레임', frameLabel(obj.selected_frame))
  )}
`);

// 신청자(대표자/담당자) 수신용 — 승인/개설 완료 + 관리자 계정 안내
const buildApprovalHtml = ({ businessName, adminId, adminUrl, shopUrl, manualUrl }) => mailShell(`
  <h2 style="margin:0 0 8px;font-size:19px">가맹점 개설이 완료되었습니다 🎉</h2>
  <p style="margin:0 0 22px;font-size:14px;color:#555;line-height:1.75">
    <b>${businessName}</b> 님, 무료쇼핑몰 가맹점 개설이 완료되었습니다.<br>
    아래 관리자 정보로 로그인하여 <b>상품 등록부터</b> 바로 시작하실 수 있습니다.
  </p>
  ${mailBox(
    mailRow('관리자 페이지', `<a href="https://${adminUrl}" style="color:#1a73e8;text-decoration:none">${adminUrl}</a>`) +
    mailRow('쇼핑몰 주소', `<a href="https://${shopUrl}" style="color:#1a73e8;text-decoration:none">${shopUrl}</a>`) +
    mailRow('아이디', `<b>${adminId}</b>`) +
    mailRow('초기 비밀번호', `아이디와 동일 (<b>${adminId}</b>)`)
  )}
  <div style="background:#fff8e1;border:1px solid #ffe0a3;border-radius:8px;padding:12px 16px;margin-top:14px;font-size:13px;color:#8a5a00;line-height:1.7">
    ⚠ 보안을 위해 <b>로그인 후 반드시 비밀번호를 변경</b>해 주세요. (관리자 페이지 우측 상단 프로필 → 비밀번호 변경)
  </div>
  <p style="margin:22px 0 0">
    <a href="${manualUrl}" style="display:inline-block;background:#141414;color:#ffffff;text-decoration:none;padding:11px 22px;border-radius:6px;font-weight:700;font-size:14px">📘 운영 매뉴얼 보기</a>
  </p>
`);

const table_name = 'merchant_applications';

// 신청자(대표자·담당자)에게 보내는 메일.
//
// ⚠ 한 통에 두 명을 묶어 보내면 안 된다.
//   Resend 는 수신자 목록에 잘못된 주소가 하나라도 있으면 **요청 전체를 422 로 거절**한다.
//   실제로 로그에 남아 있다(2026-08-13 15:41, "Invalid `to` field").
//   묶어 보내면 담당자 주소 오타 하나로 대표자까지 한 통도 못 받는다.
//   그래서 각자에게 따로 보낸다 — 한쪽이 튕겨도 다른 쪽은 간다.
//
// 그리고 결과를 반드시 로그에 남긴다. 예전에는 승인 메일에 로그가 한 줄도 없어서
// '담당자가 못 받았다'는 제보가 들어와도 보냈는지 안 보냈는지조차 확인할 수 없었다.
// 주소는 통째로 남기지 않고 가린다(로그도 개인정보다).
const maskMail = (e) => {
    const s = String(e ?? '').trim();
    if (!s) return '(빈값)';
    const [a, b] = s.split('@');
    return b ? `${a.slice(0, 2)}***@${b}` : `${s.slice(0, 2)}***`;
};
const sendToApplicants = async (받는이들, { subject, html, tag }) => {
    // 대표자와 담당자가 같은 주소면 한 번만 보낸다. 비교는 대소문자를 무시하되,
    // 실제 발송은 입력된 원본 주소로 한다(로컬파트는 규격상 대소문자를 구분한다).
    const 목록 = [];
    const 본것 = new Set();
    for (const [역할, 주소] of 받는이들) {
        const s = String(주소 ?? '').trim();
        if (!s) continue;
        const key = s.toLowerCase();
        if (본것.has(key)) continue;
        본것.add(key);
        목록.push([역할, s]);
    }
    if (!목록.length) {
        logger.warn(`[${tag}] 받는 주소가 없어 발송하지 않음`);
        return;
    }
    for (const [역할, to] of 목록) {
        // sendMail 은 실패해도 예외를 안 던지고 false 를 준다(호출측 흐름을 막지 않는다).
        const ok = await sendMail({ to, subject, html });
        logger[ok ? 'info' : 'error'](`[${tag}] ${역할} ${maskMail(to)} → ${ok ? '발송' : '실패'}`);
    }
};

const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,28}[a-z0-9]$/;
const BIZNO_RE = /^[0-9]{10}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ADMIN_ID_RE = /^[a-zA-Z0-9_-]{3,20}$/; // 가맹점 관리자 로그인 아이디

const extractIp = (req) => {
    const xf = req.headers['x-forwarded-for'];
    if (xf) return String(xf).split(',')[0].trim();
    return req.socket?.remoteAddress || '';
};

// 메인 도메인(마스터)에서 앞의 www. 제거
const getRootDomain = () => String(process.env.MAIN_FRONT_URL || '').replace(/^www\./, '');

// 현재 접속 브랜드가 마스터(메인 도메인)인지 검증.
// merchant_applications 관리는 마스터(freeshop) 브랜드 매니저만 가능해야 한다.
const isMasterManager = (req) => {
    const decode_dns = checkDns(req.cookies.dns);
    if (!decode_dns) return false;
    if (decode_dns.is_main_dns == 1) return true;
    const root = getRootDomain();
    return root && decode_dns.dns === root;
};

// 마스터(본사) 브랜드 조회. 못 찾으면 null.
const getMasterBrand = async () => {
    const rootDomain = getRootDomain();
    if (!rootDomain) return null;
    const masterRes = await readPool.query(
        `SELECT id FROM brands WHERE dns=? AND is_main_dns=1 LIMIT 1`, [rootDomain]
    );
    return masterRes[0][0] || null;
};

// 본사(마스터) 전용 가드.
// ⚠ dns 쿠키는 '신원'이 아니다: GET /api/domain?dns=... 는 인증 없이 누구나 호출할 수 있어
//    가맹점 관리자(레벨40)도 [자기 로그인 토큰 + 마스터 dns 쿠키] 조합을 손쉽게 만들 수 있다.
//    따라서 isMasterManager(=지금 보고 있는 사이트가 마스터냐)만으로는 인가가 성립하지 않는다.
// → (1) 유효한 로그인 토큰, (2) 요구 레벨, (3) '본사 브랜드 소속' 또는 플랫폼 관리자(레벨50+)까지 확인한다.
//    가맹점 관리자는 brand_id가 자기 하위 브랜드이고 레벨이 40이므로 (3)에서 차단된다.
// 통과 시 { decode_user, master }(master는 못 찾으면 null), 실패 시 응답을 보내고 null 반환.
export const requireMasterManager = async (req, res, minLevel = 10) => {
    const decode_user = checkLevel(req.cookies.token, minLevel, res);
    if (!decode_user || !isMasterManager(req)) {
        await response(req, res, -403, "권한이 없습니다", false);
        return null;
    }
    const master = await getMasterBrand();
    const isHqUser = decode_user?.level >= 50
        || (master && Number(decode_user?.brand_id) === Number(master.id));
    if (!isHqUser) {
        await response(req, res, -403, "권한이 없습니다", false);
        return null;
    }
    return { decode_user, master };
};

// 신청서에서 고를 수 있는 프레임 화이트리스트.
// front src/components/main-site/frameList.js 의 FRAMES key 목록과 반드시 일치시킬 것.
// 여기 없는 값(shop:7·8 = 예전 클라이언트 이미지 하드코딩, shop:10 = 빈 홈 컴포넌트,
// blog:3 = 미노출 등)은 신청 단계에서 거부한다. 프론트 Select는 FRAMES만 노출하지만
// API로 임의값을 보내면 그대로 브랜드가 만들어지므로 서버에서도 막는다.
// 프레임 키 → 신청 화면에 표기되는 이름. front frameList.js 의 no/title 과 반드시 동일하게 유지할 것.
// 메일에 'blog:1' 같은 내부 키가 그대로 나가면 사장님이 무엇을 신청했는지 알 수 없다.
//
// ⚠ 판매 프레임을 11개 → 6개로 줄이면서 번호를 다시 매겼다. key 는 그대로다 —
//   key 뒷숫자가 shop_demo_num/blog_demo_num 이고 이미 접수된 신청서에도 저장돼 있다.
const FRAME_LABELS = {
    'shop:1': '01 탐색 중심형',
    'shop:2': '02 비주얼 중심형',
    'blog:1': '03 매거진형',
    'blog:2': '04 스크롤형',
    'blog:4': '05 프리미엄 에디토리얼형',
    'blog:9': '06 파스텔 감성형',
};

// 판매를 중단한 프레임. 새 신청에서는 고를 수 없지만 **이미 접수된 신청건이 있어서**
// 라벨은 남겨야 한다 — 지우면 관리자 목록과 메일에 내부 키('blog:5')가 그대로 나간다.
const RETIRED_FRAME_LABELS = {
    'shop:4': '(판매중단) 다카테고리 잡화몰',
    'blog:5': '(판매중단) 다크 럭셔리',
    'blog:6': '(판매중단) 신뢰형 단일 브랜드',
    'blog:7': '(판매중단) 동양 미니멀',
    'blog:8': '(판매중단) 트렌디 그래픽',
};

// 새 신청에서 고를 수 있는 프레임(프론트 SELECTABLE_FRAME_KEYS 와 같은 목록이어야 한다).
const SELECTABLE_FRAMES = Object.keys(FRAME_LABELS);
// 값으로 인정되는 프레임 — 판매를 중단했어도 이미 저장된 값은 유효하다.
// 이 둘을 하나로 묶으면, 판매중단과 동시에 '대기 중인 신청건'이 승인 시 엉뚱한 몰로 개설된다.
const KNOWN_FRAMES = [...SELECTABLE_FRAMES, ...Object.keys(RETIRED_FRAME_LABELS)];
const isSelectableFrame = (frame) => SELECTABLE_FRAMES.includes(String(frame || ''));
const isKnownFrame = (frame) => KNOWN_FRAMES.includes(String(frame || ''));
// 메일 표기용. 알 수 없는 값이면 원본을 그대로 보여 준다(정보를 잃지 않도록).
const frameLabel = (frame) =>
    FRAME_LABELS[String(frame || '')] || RETIRED_FRAME_LABELS[String(frame || '')] || (frame || '-');

// 선택 프레임("shop:1" / "blog:4") → 데모번호 매핑
//
// ⚠ 판정에 KNOWN_FRAMES 를 쓴다(SELECTABLE 이 아니다). 판매를 중단한 프레임으로
//   **이미 접수돼 대기 중인 신청**이 있는데, 선택 가능 목록으로 판정하면 승인하는 순간
//   조용히 shop:1 로 떨어져 사장님이 고른 것과 다른 몰이 만들어진다(로그도 안 남는다).
//   정말 모르는 값일 때만 shop:1 로 떨어뜨린다(0/0 이면 404 나는 브랜드가 생긴다).
const frameToDemo = (frame) => {
    const safeFrame = isKnownFrame(frame) ? String(frame) : 'shop:1';
    const [category, num] = safeFrame.split(':');
    const n = parseInt(num) || 0;
    if (category === 'blog') return { shop_demo_num: '0', blog_demo_num: String(n) };
    return { shop_demo_num: String(n), blog_demo_num: '0' };
};

// 기본 게시판 시드는 utils.js/seed-boards.js 로 옮겼다.
// 몰을 만드는 길이 둘(신청 승인 · 브랜드설정 직접 생성)인데 여기에만 있어서
// 브랜드설정으로 만든 몰은 게시판이 통째로 없었다. 두 곳이 같은 것을 쓰게 한다.

// 마스터 하위 가맹점 중 기본 게시판이 없는 곳에 일괄 시드(멱등). 개설된 가맹점 수 반환.
export const backfillDefaultBoards = async () => {
    const rootDomain = getRootDomain();
    const masterRes = await readPool.query(
        `SELECT id FROM brands WHERE dns=? AND is_main_dns=1 LIMIT 1`, [rootDomain]
    );
    const master = masterRes[0][0];
    if (!master) throw new Error('마스터 브랜드를 찾을 수 없습니다');
    const subs = await readPool.query(
        `SELECT id, dns FROM brands WHERE parent_id=? AND is_delete=0`, [master.id]
    );
    let count = 0;
    for (const b of (subs[0] || [])) {
        await seedDefaultBoards(b.id);
        count++;
    }
    return count;
};

// 승인 시 신청 정보로 하위 가맹점(brands) 자동 생성. 생성된 brand_id 반환.
// adminId: 마스터가 가맹점과 협의해 지정하는 로그인 아이디(초기 비밀번호도 아이디와 동일).
const createSubBrandFromApplication = async (app, adminId) => {
    const rootDomain = getRootDomain();
    if (!rootDomain) throw new Error('MAIN_FRONT_URL 미설정');

    // 마스터(부모) 브랜드 조회
    const masterRes = await readPool.query(
        `SELECT id FROM brands WHERE dns=? AND is_main_dns=1 LIMIT 1`,
        [rootDomain]
    );
    const master = masterRes[0][0];
    if (!master) throw new Error('마스터 브랜드를 찾을 수 없습니다');

    const subDns = `${app.desired_slug}.${rootDomain}`;

    // 관리자 아이디 확정/검증을 브랜드 생성 '전에' 수행 (중복 시 반쪽 생성 방지)
    const finalAdminId = String(adminId || app.desired_slug || '').trim();
    if (!ADMIN_ID_RE.test(finalAdminId)) {
        throw new Error('관리자 아이디 형식이 올바르지 않습니다 (영문/숫자/-/_ 3~20자)');
    }
    const dupUser = await readPool.query(`SELECT id FROM users WHERE user_name=? LIMIT 1`, [finalAdminId]);
    if (dupUser[0]?.length > 0) {
        throw new Error('이미 사용 중인 아이디입니다: ' + finalAdminId);
    }

    // 같은 dns 브랜드가 이미 있을 때:
    //  - 이 신청 자신의 브랜드면(멱등 재승인/복구) 그대로 반환
    //  - 그 외엔 슬러그 충돌(다른 신청·몰이 이미 이 주소를 씀) → 승인 차단(에러).
    //    예전엔 조용히 그 브랜드에 연결(created:false)해버려서, 반려건의 아이디만 바꿔
    //    재승인하면 남의/기존 몰(brand)에 붙는 사고가 있었다(신청 31·39 → brand 122).
    //    이제는 URL이 겹치면 승인 자체를 막고(호출부 catch → -110), 다른 슬러그로 받게 한다.
    const dup = await readPool.query(`SELECT id FROM brands WHERE dns=? LIMIT 1`, [subDns]);
    if (dup[0]?.length > 0) {
        const dupId = dup[0][0].id;
        if (app.brand_id && String(app.brand_id) === String(dupId)) {
            return { brandId: dupId, created: false, subDns, adminId: finalAdminId };
        }
        throw new Error('이미 사용 중인 쇼핑몰 주소입니다: ' + app.desired_slug);
    }

    const demo = frameToDemo(app.selected_frame);
    const setting_obj = JSON.stringify({
        max_use_point: '0', point_rate: '0', use_point_min_price: '0', tutorial_num: '0',
        shop_demo_num: demo.shop_demo_num, blog_demo_num: demo.blog_demo_num,
        is_use_seller: '0', is_use_consignment: '0', is_use_item_card_style: '0',
        is_use_lang: '1', lang_list: ['ko', 'en', 'ja', 'cn', 'es'], default_lang: 'ko', is_use_shop_obj_style: '0', is_use_blog_obj_style: '0',
        is_use_product_sub_category: '0', product_sub_category_name: '',
    });

    const obj = {
        dns: subDns,
        admin_dns: '',
        parent_id: master.id,
        name: app.business_name,
        company_name: app.business_name,
        ceo_name: app.ceo_name || '',
        phone_num: app.cs_phone || app.ceo_phone || '',
        business_num: app.business_number || '',
        mail_order_num: app.mail_order_number || '',
        theme_css: JSON.stringify({ main_color: '#00ab55' }), // shopgo 산하 신규 몰 기본 메인색상: 초록(기존 몰은 미변경)
        // 개설 직후 홈이 백지가 되지 않도록 기본 배너슬라이드 섹션을 심는다.
        // 실제 섹션으로 저장되므로 가맹점이 디자인관리 › 메인페이지관리에서 이미지만 교체하면 된다.
        // 섹션 빌더가 아닌 데모(shop 7·8·10, blog 4~9)는 '[]' 그대로 — 심어도 화면에 안 나온다.
        blog_obj: defaultBlogObj(demo.blog_demo_num),
        shop_obj: defaultShopObj(demo.shop_demo_num),
        setting_obj,
        none_use_column_obj: '{}',
        seo_obj: JSON.stringify({ naver_token: '', google_token: '' }),
        bonaeja_obj: JSON.stringify({ api_key: '', user_id: '', sender: '' }),
        is_delete: 0,
        is_main_dns: 0,
        brand_type: 0,
        // 신규 몰은 단일 카테고리 트리로 시작(레거시 그룹 모델 안 씀).
        // 이 값이 빠져 DEFAULT 0 이 되면 쇼핑몰은 옛 그룹 모델로 동작하는데
        // 관리자 카테고리 화면은 이미 단일 트리로 동작해 서로 어긋난다.
        // (그 결과 그룹을 대분류로 만들게 되고, 그룹 이름이 화면에 안 나오는 혼란이 생겼다)
        // 개발자 경로(brand.controller.js create)와 동일하게 맞춘다.
        is_category_migrated: 1,
    };

    const result = await insertQuery('brands', obj);
    const newBrandId = result?.insertId;
    // 개설 즉시 기본 게시판(공지사항 / 1:1문의) 자동 생성. 실패해도 브랜드 생성은 유지.
    if (newBrandId) {
        try {
            await seedDefaultBoards(newBrandId);
        } catch (e) {
            logger.error('기본 게시판 시드 실패: ' + (e?.message || e));
        }
        // 단일 트리의 컨테이너 그룹 1개. 스토어는 합성 트리로 노출되지만
        // 카테고리를 만들 때 유효한 product_category_group_id 가 필요하다.
        // 이게 없으면 가맹점이 '그룹'부터 만들어야 하고, 그 그룹을 대분류로 오해하게 된다.
        try {
            await insertQuery('product_category_groups', {
                category_group_name: '카테고리',
                brand_id: newBrandId,
                max_depth: 10,
                sort_type: 0,
                is_show_header_menu: 1,
                is_use_en_name: 0,
            });
        } catch (e) {
            logger.error('기본 카테고리 그룹 시드 실패: ' + (e?.message || e));
        }
        // 가맹점 관리자 계정 생성 (레벨40). 초기 비밀번호 = 아이디 → 가맹점이 로그인 후 변경.
        const pw = await createHashedPassword(finalAdminId);
        await insertQuery('users', encForSave('users', {
            user_name: finalAdminId,
            user_pw: pw.hashedPassword,
            user_salt: pw.salt,
            name: app.manager_name || app.business_name || finalAdminId,
            // users.nickname 은 45자 — 담당자 이름(신청서 60자)·사업자명(120자)이 길면 별명만 자른다(2026-11-23).
            // 예전엔 여기서 저장이 실패하면 브랜드만 만들어지고 관리자 계정이 없는 몰이 남았다.
            nickname: Array.from(String(app.manager_name || app.business_name || finalAdminId)).slice(0, 45).join(''),
            level: 40,
            brand_id: newBrandId,
            phone_num: app.manager_phone || app.ceo_phone || '',
        }));
    }
    return { brandId: newBrandId, adminId: finalAdminId, subDns, created: true };
};

const merchantApplicationCtrl = {
    // 공개: 신청 접수
    create: async (req, res, next) => {
        try {
            const {
                business_name,
                business_number,
                mail_order_number,
                business_type,
                ceo_name,
                ceo_phone,
                ceo_email,
                manager_name,
                manager_phone,
                manager_email,
                cs_phone,
                referrer_name,
                desired_slug,
                selected_frame,
                agreement_agreed,
            } = req.body;

            if (!business_name || !ceo_name || !ceo_phone || !manager_name || !manager_phone) {
                return response(req, res, -100, "필수 항목이 누락되었습니다", false);
            }
            // 영업추천인 필수(2026-09-11 가맹점 요청 → 사장님 결정: 추천인 없으면 신청 불가)
            if (!String(referrer_name || '').trim()) {
                return response(req, res, -105, "영업추천인을 입력해 주세요", false);
            }
            const bizNo = String(business_number || '').replace(/-/g, '');
            if (!BIZNO_RE.test(bizNo)) {
                return response(req, res, -102, "사업자번호 형식이 올바르지 않습니다", false);
            }
            if (!isSelectableFrame(selected_frame)) {
                return response(req, res, -103, "선택하신 디자인 프레임을 확인할 수 없습니다. 다시 선택해 주세요.", false);
            }
            if (!ceo_email || !EMAIL_RE.test(ceo_email)) {
                return response(req, res, -103, "대표자 이메일을 정확히 입력해 주세요", false);
            }
            if (!manager_email || !EMAIL_RE.test(manager_email)) {
                return response(req, res, -104, "담당자 이메일을 정확히 입력해 주세요", false);
            }
            const slug = String(desired_slug || '').toLowerCase().trim();
            if (!SLUG_RE.test(slug)) {
                return response(req, res, -105, "가맹점명 형식이 올바르지 않습니다", false);
            }
            if (!agreement_agreed) {
                return response(req, res, -106, "약정서 동의가 필요합니다", false);
            }

            // 중복 체크는 "실제 운영 중인 쇼핑몰(brands) 주소"와만 한다.
            // 처리 전(pending) 신청끼리는 중복을 허용 — 승인·개설은 우리가 수동으로 하며,
            // 이때 slug가 겹치면 확인/조정하면 되고, 브랜드 생성 단계에서 dns 중복이 한 번 더 방지된다.
            const mainDomain = process.env.MAIN_FRONT_URL || '';
            if (mainDomain) {
                const fullDns = `${slug}.${mainDomain.replace(/^www\./, '')}`;
                const dupBrand = await readPool.query(
                    `SELECT id FROM brands WHERE dns=? LIMIT 1`,
                    [fullDns]
                );
                if (dupBrand[0]?.length > 0) {
                    return response(req, res, -101, "이미 운영 중인 쇼핑몰 주소입니다", false);
                }
            }

            const obj = {
                business_name,
                business_number: bizNo,
                mail_order_number: mail_order_number || '',
                business_type: Array.from(String(business_type || '').trim()).slice(0, 60).join(''),
                ceo_name,
                ceo_phone,
                ceo_email: ceo_email || '',
                manager_name,
                manager_phone,
                manager_email: manager_email || '',
                cs_phone: cs_phone || '',
                referrer_name: referrer_name || '',
                desired_slug: slug,
                selected_frame: selected_frame || '',
                agreement_agreed: 1,
                agreement_agreed_at: new Date(),
                agreement_agreed_ip: extractIp(req),
                status: 'pending',
            };

            await insertQuery(`${table_name}`, obj);

            // 운영사(마스터)에게 신청 알림 메일 (실패해도 접수는 성공 처리)
            // 수신자 = env MAIL_TO. 미설정 시에만 office@forspay.com으로 폴백.
            // (env를 '지우면' 폴백이 켜져 office로 감 → 테스트 시엔 MAIL_TO를 원하는 주소로 '지정'할 것)
            const operatorTo = process.env.MAIL_TO || 'office@forspay.com';
            logger.info(`[가맹점신청] 운영사 알림 수신자 → ${operatorTo} (env MAIL_TO=${process.env.MAIL_TO || '(미설정)'})`);
            sendMail({
                to: operatorTo,
                subject: `[ShopGo] 새 가맹점 신청 - ${obj.business_name}`,
                html: buildApplicationMailHtml(obj),
            }).catch(() => { });

            // 신청자(대표자·담당자)에게 접수 확인 메일. 각자 따로 보낸다(위 sendToApplicants 주석 참고).
            // 실패해도 접수 자체는 성공 처리한다 — 메일이 안 갔다고 신청을 무르면 더 나쁘다.
            {
                const rootDomain = getRootDomain();
                const shopUrl = rootDomain ? `${obj.desired_slug}.${rootDomain}` : obj.desired_slug;
                sendToApplicants([['대표자', obj.ceo_email], ['담당자', obj.manager_email]], {
                    subject: `[ShopGo] 무료쇼핑몰 신청이 접수되었습니다 - ${obj.business_name}`,
                    html: buildApplicantReceiptHtml(obj, shopUrl),
                    tag: '가맹점신청-접수',
                }).catch(() => { });
            }

            return response(req, res, 100, "success", {});
        } catch (err) {
            console.log(err);
            logger.error(JSON.stringify(err?.response?.data || err?.message || err));
            return response(req, res, -200, 서버오류문구(err), false);
        }
    },

    // 공개: 슬러그 중복 확인
    checkSlug: async (req, res, next) => {
        try {
            const slug = String(req.query.name || '').toLowerCase().trim();
            if (!SLUG_RE.test(slug)) {
                return response(req, res, 100, "success", { available: false, reason: 'invalid' });
            }
            const dup = await readPool.query(
                `SELECT id FROM ${table_name} WHERE desired_slug=? AND status IN ('pending','approved') LIMIT 1`,
                [slug]
            );
            if (dup[0]?.length > 0) {
                return response(req, res, 100, "success", { available: false, reason: 'taken' });
            }
            const mainDomain = process.env.MAIN_FRONT_URL || '';
            if (mainDomain) {
                const fullDns = `${slug}.${mainDomain.replace(/^www\./, '')}`;
                const dupBrand = await readPool.query(
                    `SELECT id FROM brands WHERE dns=? LIMIT 1`,
                    [fullDns]
                );
                if (dupBrand[0]?.length > 0) {
                    return response(req, res, 100, "success", { available: false, reason: 'taken' });
                }
            }
            return response(req, res, 100, "success", { available: true });
        } catch (err) {
            console.log(err);
            logger.error(JSON.stringify(err?.response?.data || err?.message || err));
            return response(req, res, -200, 서버오류문구(err), false);
        }
    },

    // 매니저 전용: 신청 목록
    list: async (req, res, next) => {
        try {
            if (!await requireMasterManager(req, res)) return;
            let columns = [`${table_name}.*`];
            let sql = `SELECT ${process.env.SELECT_COLUMN_SECRET} FROM ${table_name} `;
            // 예전엔 status 값을 SQL 문자열에 직접 이어 붙였다(홑따옴표만 제거).
            // 역슬래시로 끝나는 값이면 닫는 따옴표가 이스케이프돼 뒤 절과 섞인다.
            // 본사 매니저 인증 뒤라 외부 공격 경로는 아니지만 바인딩으로 바꾼다.
            // getSelectQueryList 의 5번째 인자가 바인딩 파라미터 배열이다.
            let params = [];
            sql += ` WHERE 1=1 `;
            if (req.query.status) {
                sql += ` AND ${table_name}.status=? `;
                params.push(String(req.query.status));
            }
            // 정렬/LIMIT은 getSelectQueryList가 자체적으로 붙인다(기본 id DESC = 최신순).
            // 여기서 ORDER BY를 또 붙이면 ORDER BY가 중복돼 SQL 문법 오류가 난다.
            const data = await getSelectQueryList(sql, columns, req.query, [], params);
            return response(req, res, 100, "success", data);
        } catch (err) {
            console.log(err);
            logger.error(JSON.stringify(err?.response?.data || err?.message || err));
            return response(req, res, -200, 서버오류문구(err), false);
        }
    },

    // 매니저 전용: 개설된 하위 가맹점 현황 + 매출 집계 (마스터 대시보드 / 가맹점 현황 페이지용)
    merchants: async (req, res, next) => {
        try {
            const auth = await requireMasterManager(req, res);
            if (!auth) return;
            const { master } = auth;
            const { s_dt, e_dt } = req.query;
            if (!master) {
                return response(req, res, 100, "success", { merchants: [], summary: { merchant_count: 0, total_sales: 0, order_count: 0 } });
            }
            // 매출 = 결제완료 이후 단계(trx_status>=5) & 미취소 합계.
            // is_cancel=0 만으로는 부족하다 — 그건 취소 원장 행(음수)만 걸러낸다.
            // 취소된 원주문은 is_cancel_trans=1 이고 금액이 양수라 그대로 매출에 남았다.
            // 집계를 마스터의 하위 가맹점으로만 스코프(transactions 전체 스캔 방지).
            let joinDate = '';
            const params = [];
            if (s_dt) { joinDate += ` AND t.created_at >= ? `; params.push(`${s_dt} 00:00:00`); }
            if (e_dt) { joinDate += ` AND t.created_at <= ? `; params.push(`${e_dt} 23:59:59`); }
            params.push(master.id);
            // 가맹점 관리자(레벨40) 계정은 상관 서브쿼리로 가져온다.
            // - 브랜드당 레벨40이 여러 개여도 항상 1행(id 최소값)만 나오도록 ORDER BY id ASC LIMIT 1.
            // - 관리자가 없는 브랜드는 NULL.
            // - JOIN이 아닌 서브쿼리라서 매출 SUM/COUNT가 부풀지 않고 GROUP BY도 그대로 유효하다
            //   (서브쿼리는 GROUP BY 키인 b.id에만 의존 → ONLY_FULL_GROUP_BY 안전).
            // - user_name(아이디)은 암호화 대상이 아니라 반환 가능. name/phone_num/비밀번호 해시는 절대 반환하지 않는다.
            const sql = `
                SELECT b.id, b.name, b.dns, b.created_at, b.logo_img,
                       COALESCE(SUM(t.amount), 0) AS sales,
                       COUNT(t.id) AS order_count,
                       (SELECT u.id        FROM users u WHERE u.brand_id=b.id AND u.level=40 AND u.is_delete=0 ORDER BY u.id ASC LIMIT 1) AS admin_user_id,
                       (SELECT u.user_name FROM users u WHERE u.brand_id=b.id AND u.level=40 AND u.is_delete=0 ORDER BY u.id ASC LIMIT 1) AS admin_user_name
                FROM brands b
                LEFT JOIN transactions t
                  ON t.brand_id = b.id AND t.trx_status >= 5 AND t.is_cancel = 0 AND t.is_cancel_trans = 0${joinDate}
                WHERE b.parent_id = ? AND b.is_delete = 0
                GROUP BY b.id, b.name, b.dns, b.created_at, b.logo_img
                ORDER BY sales DESC, b.created_at DESC`;
            const rows = (await readPool.query(sql, params))[0];
            // 가맹점 관리자 연락처(users.phone_num)는 AES 암호화 저장이라 위 SQL의 서브쿼리로 뽑으면 암호문이 그대로 나온다.
            // → 브랜드 id들을 모아 '한 번만' 조회한 뒤 decRows('users', ...)로 복호화해서 매핑한다(N+1 방지).
            // ⚠ 조회 컬럼은 id/brand_id/user_name/phone_num 뿐 — user_pw/user_salt/otp_token 등 자격증명은 애초에 SELECT하지 않는다.
            const brandIds = rows.map((r) => r.id);
            const adminInfoByBrand = {};
            if (brandIds.length > 0) {
                const ph = brandIds.map(() => '?').join();
                const adminRows = (await readPool.query(
                    `SELECT id, brand_id, user_name, name, phone_num FROM users
                     WHERE brand_id IN (${ph}) AND level=40 AND is_delete=0 ORDER BY id ASC`,
                    brandIds
                ))[0];
                decRows('users', adminRows); // 실명·전화번호 복호화(평문/암호문 자동판별)
                // 브랜드당 id 최소값 1건만 사용 → 목록의 admin_user_id·비밀번호 초기화 대상과 '같은 계정'의 정보가 된다.
                // (ORDER BY id ASC 이므로 먼저 만나는 행이 최소 id)
                adminRows.forEach((u) => {
                    if (adminInfoByBrand[u.brand_id] === undefined) {
                        adminInfoByBrand[u.brand_id] = {
                            name: u.name || null,
                            phone_num: u.phone_num || null,
                        };
                    }
                });
            }
            const merchants = rows.map((r) => ({
                id: r.id,
                name: r.name,
                dns: r.dns,
                created_at: r.created_at,
                logo_img: r.logo_img,
                sales: Number(r.sales) || 0,
                order_count: Number(r.order_count) || 0,
                admin_user_id: r.admin_user_id ?? null,
                admin_user_name: r.admin_user_name ?? null,
                // 레벨40 관리자가 없는 브랜드는 admin_user_id와 동일하게 null.
                // admin_name(실명)은 '아이디 찾기'가 매칭에 쓰는 값이라, 비어 있으면 그 계정은
                // 아이디 찾기가 불가능하다 → 본사가 화면에서 바로 알아볼 수 있도록 함께 내려준다.
                admin_name: adminInfoByBrand[r.id]?.name ?? null,
                admin_phone_num: adminInfoByBrand[r.id]?.phone_num ?? null,
            }));
            const summary = {
                merchant_count: merchants.length,
                total_sales: merchants.reduce((a, m) => a + m.sales, 0),
                order_count: merchants.reduce((a, m) => a + m.order_count, 0),
            };
            return response(req, res, 100, "success", { merchants, summary });
        } catch (err) {
            console.log(err);
            logger.error(JSON.stringify(err?.response?.data || err?.message || err));
            return response(req, res, -200, 서버오류문구(err), false);
        }
    },

    // 가맹점별 매출 — 최상위 관리자(레벨50)만. 본사 계정(레벨40)은 주소를 직접 불러도 403.
    //   화면: /manager/merchant-sales. s_dt·e_dt(주문한 날, yyyy-mm-dd)가 없으면 전체 기간.
    sales: async (req, res, next) => {
        try {
            const auth = await requireMasterManager(req, res, 50);
            if (!auth) return;
            if (!auth.master) return response(req, res, -404, "마스터 브랜드를 찾을 수 없습니다", false);
            const data = await 가맹점매출({ master_id: auth.master.id, s_dt: req.query.s_dt, e_dt: req.query.e_dt });
            return response(req, res, 100, "success", data);
        } catch (err) {
            logger.error(`[가맹점 매출] ${err?.sqlMessage || err?.message || err}`);
            return response(req, res, -200, 서버오류문구(err), false);
        }
    },

    // 매니저 전용: 특정 하위 가맹점의 상세 내역 (상태별 집계 + 최근 주문). 마스터의 하위 가맹점만 조회 허용.
    merchantDetail: async (req, res, next) => {
        try {
            const auth = await requireMasterManager(req, res);
            if (!auth) return;
            const { master } = auth;
            const { id } = req.params;
            const { s_dt, e_dt } = req.query;
            if (!master) {
                return response(req, res, -404, "마스터 브랜드를 찾을 수 없습니다", false);
            }
            // 대상이 마스터의 하위 가맹점인지 검증 (무관 브랜드 조회 차단)
            // brands.phone_num = 쇼핑몰 자체 고객센터 번호(공개용). PII_FIELDS에 brands가 없으므로 평문 → 복호화 불필요.
            const brandRes = await readPool.query(
                `SELECT id, name, dns, created_at, phone_num FROM brands WHERE id=? AND parent_id=? AND is_delete=0 LIMIT 1`,
                [id, master.id]
            );
            const brand = brandRes[0][0];
            if (!brand) {
                return response(req, res, -403, "해당 가맹점을 조회할 권한이 없습니다", false);
            }

            // 가맹점 관리자(레벨40) 계정 연락처 — 목록/비밀번호 초기화와 동일 기준(id 최소값 1건).
            // users.name/phone_num은 암호화 저장이므로 decRow('users', ...)로 복호화한다.
            // ⚠ 자격증명(user_pw/user_salt/otp_token)은 SELECT 자체를 하지 않는다.
            const adminRes = await readPool.query(
                `SELECT id, user_name, name, phone_num FROM users WHERE brand_id=? AND level=40 AND is_delete=0 ORDER BY id ASC LIMIT 1`,
                [brand.id]
            );
            const admin = decRow('users', adminRes[0][0]);
            brand.admin_user_id = admin?.id ?? null;
            brand.admin_user_name = admin?.user_name ?? null;
            // 실명(name)은 '아이디 찾기'의 매칭 기준이라 비어 있으면 그 계정은 아이디 찾기가 불가능하다.
            brand.admin_name = admin?.name || null;
            brand.admin_phone_num = admin?.phone_num || null;

            let dateWhere = '';
            const dateParams = [];
            if (s_dt) { dateWhere += ` AND created_at >= ? `; dateParams.push(`${s_dt} 00:00:00`); }
            if (e_dt) { dateWhere += ` AND created_at <= ? `; dateParams.push(`${e_dt} 23:59:59`); }

            // 상태별 집계(미취소)
            const statusRows = (await readPool.query(
                `SELECT trx_status, COUNT(*) AS cnt, SUM(amount) AS amt FROM transactions WHERE brand_id=? AND is_cancel=0 AND is_cancel_trans=0 AND is_delete=0${dateWhere} GROUP BY trx_status`,
                [brand.id, ...dateParams]
            ))[0];
            const status = {};
            statusRows.forEach((r) => { status[r.trx_status] = { cnt: Number(r.cnt) || 0, amt: Number(r.amt) || 0 }; });
            // 취소 건수 — 실제 취소일 기준. 반영은 실제 취소보다 늦으므로 시작일은 created_at 으로도 걸어 인덱스를 태운다.
            let cancelWhere = '';
            const cancelParams = [];
            if (s_dt) { cancelWhere += ` AND created_at >= ? AND ${실제취소시각식()} >= ? `; cancelParams.push(`${s_dt} 00:00:00`, `${s_dt} 00:00:00`); }
            if (e_dt) { cancelWhere += ` AND ${실제취소시각식()} <= ? `; cancelParams.push(`${e_dt} 23:59:59`); }
            const cancelRow = (await readPool.query(
                `SELECT COUNT(*) AS cnt FROM transactions WHERE brand_id=? AND is_cancel=1 AND is_delete=0${cancelWhere}`,
                [brand.id, ...cancelParams]
            ))[0][0];
            // 총 매출/주문(결제완료 이후, 미취소)
            const totalRow = (await readPool.query(
                `SELECT COALESCE(SUM(amount),0) AS sales, COUNT(*) AS cnt FROM transactions WHERE brand_id=? AND trx_status>=5 AND is_cancel=0 AND is_cancel_trans=0 AND is_delete=0${dateWhere}`,
                [brand.id, ...dateParams]
            ))[0][0];
            // 부분취소로 돌려준 현금은 주문 금액(amount)에 그대로 남아 있다 — 상태별·총매출에서 뺀다(2026-11-20, 주문일 기준).
            try {
                const [부분주문] = await readPool.query(
                    `SELECT id, trx_status FROM transactions WHERE brand_id=? AND is_cancel=0 AND is_cancel_trans=0 AND is_delete=0${dateWhere}
                       AND EXISTS (SELECT 1 FROM transaction_cancels tc WHERE tc.trans_id=transactions.id)`,
                    [brand.id, ...dateParams]);
                if (부분주문.length) {
                    const 합 = await 부분환불합(부분주문.map((r) => r.id));
                    for (const r of 부분주문) {
                        const 현금 = 합[r.id]?.cash || 0;
                        if (!현금) continue;
                        if (status[r.trx_status]) status[r.trx_status].amt = Math.max(0, status[r.trx_status].amt - 현금);
                        if (Number(r.trx_status) >= 5 && totalRow) totalRow.sales = Math.max(0, (Number(totalRow.sales) || 0) - 현금);
                    }
                }
            } catch (e) {
                logger.error(`[가맹점 요약] 부분취소 차감 실패(차감 없이 냄): ${e?.sqlMessage || e?.message || e}`);
            }
            // 최근 주문 30건
            const orders = (await readPool.query(
                `SELECT id, buyer_name, amount, trx_status, is_cancel, trx_dt, trx_tm, created_at FROM transactions WHERE brand_id=?${dateWhere} ORDER BY id DESC LIMIT 30`,
                [brand.id, ...dateParams]
            ))[0];
            decRows('transactions', orders); // 주문자명 복호화

            return response(req, res, 100, "success", {
                brand,
                summary: {
                    total_sales: Number(totalRow?.sales) || 0,
                    order_count: Number(totalRow?.cnt) || 0,
                    status,
                    cancel_count: Number(cancelRow?.cnt) || 0,
                },
                orders,
            });
        } catch (err) {
            console.log(err);
            logger.error(JSON.stringify(err?.response?.data || err?.message || err));
            return response(req, res, -200, 서버오류문구(err), false);
        }
    },

    // 매니저 전용(본사/마스터): 하위 가맹점 관리자(레벨40) 비밀번호를 "본인 아이디"로 초기화.
    // 개설 시 초기 비밀번호 규칙(비밀번호=아이디)과 동일하게 되돌리는 동작.
    // 마스터의 하위 가맹점만 대상 → 무관한 브랜드 계정 초기화 차단.
    resetMerchantAdminPassword: async (req, res, next) => {
        try {
            // 다른 가맹점 계정을 탈취할 수 있는 동작이므로 관리자급(40+) 본사 계정만 허용.
            const auth = await requireMasterManager(req, res, 40);
            if (!auth) return;
            const { decode_user, master } = auth;
            const { id } = req.params;
            if (!master) {
                return response(req, res, -404, "마스터 브랜드를 찾을 수 없습니다", false);
            }
            // 대상이 마스터의 하위 가맹점인지 검증 (무관 브랜드 초기화 차단)
            const brandRes = await readPool.query(
                `SELECT id, name, dns FROM brands WHERE id=? AND parent_id=? AND is_delete=0 LIMIT 1`,
                [id, master.id]
            );
            const brand = brandRes[0][0];
            if (!brand) {
                return response(req, res, -100, "가맹점을 찾을 수 없습니다.", false);
            }
            // 해당 가맹점의 관리자(레벨40) 계정 — 여러 개면 id 최소값 1개 (목록 API와 동일 기준)
            const adminRes = await readPool.query(
                `SELECT id, user_name FROM users WHERE brand_id=? AND level=40 AND is_delete=0 ORDER BY id ASC LIMIT 1`,
                [brand.id]
            );
            const admin = adminRes[0][0];
            if (!admin || !admin.user_name) {
                return response(req, res, -100, "가맹점 관리자 계정을 찾을 수 없습니다.", false);
            }
            // 초기화 값 = 관리자 본인 아이디(user_name). salt도 새로 발급해 user_pw와 함께 갱신.
            const pw_data = await createHashedPassword(admin.user_name);
            await updateQuery('users', {
                user_pw: pw_data.hashedPassword,
                user_salt: pw_data.salt,
            }, admin.id);
            // 감사 로그: 누가 어떤 가맹점의 어떤 계정을 초기화했는지
            logger.info(`[merchant-admin-pw-reset] by user_id=${decode_user?.id} (level=${decode_user?.level}) ip=${extractIp(req)} -> brand_id=${brand.id} (${brand.dns}) target_user_id=${admin.id} user_name=${admin.user_name}`);
            return response(req, res, 100, "success", { user_name: admin.user_name });
        } catch (err) {
            console.log(err);
            logger.error(JSON.stringify(err?.response?.data || err?.message || err));
            return response(req, res, -200, 서버오류문구(err), false);
        }
    },

    // 공개: 가맹점·상품 검색 (메인 사이트 방문자용)
    // 가맹점명 / 주소(dns) / 상품명 중 하나라도 일치하면 해당 가맹점 + 상품 반환.
    // 스코프: 현재 마스터의 서브브랜드(parent_id=master)만 → 무관 브랜드 노출 방지.
    searchShops: async (req, res, next) => {
        try {
            const q = String(req.query.q || '').trim();
            // 부하 방지: 2글자 미만은 검색하지 않음
            if (q.length < 2) {
                return response(req, res, 100, "success", { shops: [] });
            }
            const rootDomain = getRootDomain();
            const masterRes = await readPool.query(
                `SELECT id FROM brands WHERE dns=? AND is_main_dns=1 LIMIT 1`,
                [rootDomain]
            );
            const master = masterRes[0][0];
            if (!master) {
                return response(req, res, 100, "success", { shops: [] });
            }
            const like = `%${q}%`;
            // (가맹점명/주소) 매칭
            const byBrand = await readPool.query(
                `SELECT id FROM brands WHERE parent_id=? AND is_delete=0 AND (is_closure IS NULL OR is_closure!=1) AND (name LIKE ? OR dns LIKE ?) LIMIT 100`,
                [master.id, like, like]
            );
            // (상품명) 매칭 → 해당 상품이 속한 가맹점
            const byProduct = await readPool.query(
                `SELECT DISTINCT b.id FROM brands b JOIN products p ON p.brand_id=b.id
                 WHERE b.parent_id=? AND b.is_delete=0 AND (b.is_closure IS NULL OR b.is_closure!=1) AND p.is_delete=0 AND (p.product_name LIKE ? OR p.lang_obj LIKE ?) LIMIT 100`,
                [master.id, like, like]
            );
            const idSet = new Set();
            byBrand[0].forEach((r) => idSet.add(r.id));
            byProduct[0].forEach((r) => idSet.add(r.id));
            const ids = [...idSet].slice(0, 30);
            if (ids.length === 0) {
                return response(req, res, 100, "success", { shops: [] });
            }
            const ph = ids.map(() => '?').join();
            const brandsRes = await readPool.query(
                `SELECT id, name, dns, logo_img FROM brands WHERE id IN (${ph}) AND is_delete=0`,
                ids
            );
            const productsRes = await readPool.query(
                `SELECT id, brand_id, product_name, product_sale_price, product_img, lang_obj
                 FROM products WHERE brand_id IN (${ph}) AND is_delete=0 ORDER BY id DESC LIMIT 800`,
                ids
            );
            const prodByBrand = {};
            productsRes[0].forEach((p) => {
                if (!prodByBrand[p.brand_id]) prodByBrand[p.brand_id] = [];
                prodByBrand[p.brand_id].push({
                    id: p.id,
                    product_name: p.product_name,
                    product_sale_price: p.product_sale_price,
                    product_img: p.product_img,
                    lang_obj: p.lang_obj,
                });
            });
            const shops = brandsRes[0].map((b) => ({
                name: b.name,
                dns: b.dns,
                logo_img: b.logo_img,
                products: (prodByBrand[b.id] || []).slice(0, 12),
            }));
            return response(req, res, 100, "success", { shops });
        } catch (err) {
            console.log(err);
            logger.error(JSON.stringify(err?.response?.data || err?.message || err));
            return response(req, res, -200, 서버오류문구(err), false);
        }
    },

    // 매니저 전용: 신청 단건
    get: async (req, res, next) => {
        try {
            if (!await requireMasterManager(req, res)) return;
            const { id } = req.params;
            const result = await readPool.query(`SELECT * FROM ${table_name} WHERE id=?`, [id]);
            const data = result[0][0];
            return response(req, res, 100, "success", data);
        } catch (err) {
            console.log(err);
            logger.error(JSON.stringify(err?.response?.data || err?.message || err));
            return response(req, res, -200, 서버오류문구(err), false);
        }
    },

    // 매니저 전용: 상태 변경
    updateStatus: async (req, res, next) => {
        try {
            // 승인(=브랜드+레벨40 계정 생성)과 신청 삭제는 되돌리기 어려운 조작이다.
            // 기본값 10 이면 본사 브랜드 소속 레벨10~20 계정도 가맹점을 개설·삭제할 수 있었다 —
            // 정작 '가맹점 비밀번호 초기화'는 40 을 요구해 기준이 역전돼 있었다. 40 으로 맞춘다.
            if (!await requireMasterManager(req, res, 40)) return;
            const { id, status, memo, brand_id, admin_id } = req.body;
            if (!id || !status) {
                return response(req, res, -100, "필수 항목이 누락되었습니다", false);
            }
            if (!['pending', 'approved', 'rejected'].includes(status)) {
                return response(req, res, -100, "상태값이 올바르지 않습니다", false);
            }
            const obj = { status };
            if (memo !== undefined) obj.memo = memo;
            if (brand_id !== undefined) obj.brand_id = brand_id;

            let app = null;
            let approval = null;
            // 승인 시: 아직 연결된 brand가 없으면 하위 가맹점 자동 생성
            if (status === 'approved') {
                const appRes = await readPool.query(`SELECT * FROM ${table_name} WHERE id=?`, [id]);
                app = appRes[0][0];
                if (!app) {
                    return response(req, res, -100, "신청 내역을 찾을 수 없습니다", false);
                }
                if (!app.brand_id && !brand_id) {
                    try {
                        approval = await createSubBrandFromApplication(app, admin_id);
                        if (approval?.brandId) obj.brand_id = approval.brandId;
                    } catch (e) {
                        logger.error('sub-brand 생성 실패: ' + (e?.message || e));
                        return response(req, res, -110, e?.message || "하위 가맹점 생성 실패", false);
                    }
                }
            }

            await updateQuery(`${table_name}`, obj, id);

            // 신규 개설된 경우 신청자(대표자·담당자)에게 승인/계정 안내 메일 (실패해도 승인은 성공)
            if (approval?.created && app) {
                const rootDomain = getRootDomain();
                sendToApplicants([['대표자', app.ceo_email], ['담당자', app.manager_email]], {
                    subject: `[ShopGo] 가맹점 개설이 완료되었습니다 - ${app.business_name}`,
                    html: buildApprovalHtml({
                        businessName: app.business_name,
                        adminId: approval.adminId,
                        adminUrl: `${approval.subDns}/manager`,
                        shopUrl: approval.subDns,
                        manualUrl: rootDomain ? `https://${rootDomain}/manual` : '/manual',
                    }),
                    tag: '가맹점신청-승인',
                }).catch(() => { });
            } else if (status === 'approved') {
                // 여기로 오는 대표적인 경우: **이미 몰이 만들어진 건을 반려했다가 다시 승인**.
                // 브랜드도 계정도 그대로라 '개설이 완료되었습니다'를 또 보내면 아이디가 바뀐 줄 안다.
                // 그래서 안 보내는 것이 맞는데, 아무 흔적이 없으면 '메일이 왜 안 왔냐'를 확인할 길이 없다.
                logger.info(`[가맹점신청-승인] 신청 ${id}: 새로 개설된 것이 아니라 안내메일 생략`
                    + ` (brand_id=${obj.brand_id ?? app?.brand_id ?? '-'})`);
            }

            return response(req, res, 100, "success", { brand_id: obj.brand_id });
        } catch (err) {
            console.log(err);
            logger.error(JSON.stringify(err?.response?.data || err?.message || err));
            return response(req, res, -200, 서버오류문구(err), false);
        }
    },

    // 매니저 전용: 삭제
    remove: async (req, res, next) => {
        try {
            // 승인(=브랜드+레벨40 계정 생성)과 신청 삭제는 되돌리기 어려운 조작이다.
            // 기본값 10 이면 본사 브랜드 소속 레벨10~20 계정도 가맹점을 개설·삭제할 수 있었다 —
            // 정작 '가맹점 비밀번호 초기화'는 40 을 요구해 기준이 역전돼 있었다. 40 으로 맞춘다.
            if (!await requireMasterManager(req, res, 40)) return;
            const { id } = req.params;
            await deleteQuery(`${table_name}`, { id });
            return response(req, res, 100, "success", {});
        } catch (err) {
            console.log(err);
            logger.error(JSON.stringify(err?.response?.data || err?.message || err));
            return response(req, res, -200, 서버오류문구(err), false);
        }
    },
};

export default merchantApplicationCtrl;
