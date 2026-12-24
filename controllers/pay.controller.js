"use strict";
import axios from "axios";
import { 포인트사용상한, 적립예정 } from '../utils.js/point-policy.js';
import { checkIsManagerUrl, returnMoment } from "../utils.js/function.js";
import { hashOrderPassword } from "../utils.js/order-password.js";
import {
  deleteQuery,
  getSelectQueryList,
  insertQuery,
  selectQuerySimple,
  updateQuery, hasColumn } from "../utils.js/query-util.js";
import { canWriteBrand, checkDns, checkLevel, isItemBrandIdSameDnsId, lowLevelException, response, settingFiles, errText, 서버오류문구 } from "../utils.js/util.js";
import "dotenv/config";
import logger from "../utils.js/winston/index.js";
import _ from "lodash";
import { readPool, writePool } from "../config/db-pool.js";
import { calcAgentPrice, loadSellerFees } from "../utils.js/seller-price.js";
import crypto from 'crypto';
import qs from 'qs';
import { requestPayment, getStatusByOrderNo, cancelPayment } from "../utils.js/payments/payletter.js";
import { createSession as forspayCreateSession, getLaunch as forspayGetLaunch, getTransaction as forspayGetTransaction, getCancelRecords as forspayGetCancelRecords, cancelTransaction as forspayCancelTransaction, verifyWebhookSignature as forspayVerifySig, getForspayMethod, FORSPAY_API_BASE, 거절코드, 거절안내 } from "../utils.js/payments/forspay.js";
import { encForSave, decRow } from "../utils.js/pii.js";
import { 실패후대분류다시확인 } from "../utils.js/payments/forspay-allowed.js";
import { 실패사유분류 } from "../utils.js/payments/fail-reason.js";
import { 추가배송비, 추가비줄 } from "../utils.js/island-fee.js";
import { saveOrderFormValues, findMissingOrderFormField } from "../utils.js/order-form.js";
import { checkStock, decreaseStock, restoreStock, findMissingRequiredOption, checkPurchaseLimit } from "../utils.js/product-options.js";
import { applyCancelEffects, markCanceled, getCancelState, cancelLines, withCancelLock, 추가상품줄인가, 취소미리보기 } from "../utils.js/cancel.js";
import { 링크준비됨, 링크만들기, 링크토큰, 링크토큰맞나, 링크찾기, 링크상태, 링크다시받기, 보낼링크, 링크그만두기, 링크결제반영, 링크정기확인, 이주문의링크인가 } from "../utils.js/payments/forspay-link.js";
import { 문자설정됨, 주소서명, 주소서명맞나, 링크문자보내기 } from '../utils.js/payments/link-sms.js';
import { 결제대기정리 } from "../utils.js/schedules/cleanup-abandoned.js";
import { 결제주문번호, 우리결제번호, 묶음주문들, 묶음금액, 묶음현금환불, 묶음주문번호, 묶음최대 } from "../utils.js/pay-group.js";
import { logTrx, actorOf } from "../utils.js/trx-log.js";
import { 늦은승인정리 } from "../utils.js/late-approve.js";
import { 새주문알림예약 } from "../utils.js/alimtalk.js";


const table_name = "transactions";

// 부분취소를 지원하는 결제수단(trx_method).
//
// 41 = 포스페이. cancel API 의 amount 가 선택 파라미터이고(생략 시 전액),
//      조회의 cxl_seq 가 "취소 순번(0=원승인, 부분취소는 1,2,…)" 이라 여러 번 나눠 취소도 된다.
// 40 = 페이레터는 우리 연동이 전체취소뿐이다(함수 주석부터 '전체취소', body 에 금액이 없다).
// 핀트리·헥토는 partCanFlg='1' 로 가능하지만 mid·tid·encData 를 화면이 만들어 보내는 구조라
// 부분취소용 서명을 다시 설계해야 한다 — 쓰는 가맹점이 생기면 그때 붙인다.
//
// ⚠ 지원 안 하는 PG 에 부분취소를 걸면 **전액이 취소된다**. 목록에 없으면 막는다.
const PARTIAL_CANCEL_METHODS = [41];

// transaction_orders.order_groups(JSON 문자열)를 배열로. 깨진 값이면 빈 배열 — 취소 자체를 막지 않는다.
const 옵션스냅샷 = (raw) => {
  try { const v = typeof raw === 'string' ? JSON.parse(raw) : raw; return Array.isArray(v) ? v : []; }
  catch (e) { return []; }
};

// ── 칸 길이(2026-11-23 점검) ─────────────────────────────────────────────
// MySQL VARCHAR 는 글자(코드포인트) 수로 잰다 — JS length(UTF-16)가 아니라 Array.from 으로 센다.
const 글자수 = (v) => Array.from(String(v ?? '')).length;

// 주문명(transactions.item_name VARCHAR(150)). 프론트가 「첫 상품명 외 N건」으로 만들어 보낸다.
// 상품명이 150자까지라 여러 줄을 담으면 칸을 넘어 주문 저장이 통째로 실패한다(아직 걸린 주문은 없음) —
// 넘치면 상품명 쪽을 줄이고 「외 N건」은 남긴다.
const 주문명최대 = 150;
const 주문명맞추기 = (v) => {
  if (v === undefined || v === null) return v;
  const 글 = String(v).trim();
  if (글자수(글) <= 주문명최대) return 글;
  const m = 글.match(/^([\s\S]*?)( 외 \d+건)$/);
  const 꼬리 = m ? m[2] : '';
  const 앞 = m ? m[1] : 글;
  return Array.from(앞).slice(0, 주문명최대 - 글자수(꼬리) - 1).join('') + '…' + 꼬리;
};

// 주문자·받는 분 이름은 암호화해 255자 칸에 넣는다 — 평문 153바이트(한글 약 51자)까지 들어간다.
// 주문서는 50자까지만 받는다(maxLength). 화면을 거치지 않은 요청도 여기서 막는다.
const 이름너무김 = (v) => Buffer.byteLength(String(v ?? ''), 'utf8') > 150;

// 주문 줄의 옵션 스냅샷(transaction_orders.order_groups VARCHAR(12000), 2026-11-23 5000→12000).
// 프론트가 고른 옵션 그룹을 등록 시각·설명·번역까지 통째로 보낸다 — 그룹이 아주 많으면 칸을 넘어 주문 저장이 실패한다.
// 넘칠 때만 화면·취소·재고·후기가 안 쓰는 값부터 덜어 내고, 그래도 넘치면 번역(lang_obj)까지 뺀다.
// id·group_name·option_name·option_price·addon_line 은 남긴다(재고 되돌리기·추가상품 판정·후기 옵션 문구가 쓴다).
const 옵션칸최대 = 12000;
const 안쓰는옵션값 = ['created_at', 'updated_at', 'is_delete', 'group_description', 'group_img', 'option_description', 'option_img', 'stock_qty', 'is_soldout', 'sort'];
const 옵션칸맞추기 = (groups) => {
  const 원본 = Array.isArray(groups) ? groups : [];
  const 처음 = JSON.stringify(원본);
  if (글자수(처음) <= 옵션칸최대) return 처음;
  const 덜기 = (빼기) => 원본.map((g) => {
    if (!g || typeof g !== 'object') return g;
    const 그룹 = _.omit(g, 빼기);
    return Array.isArray(g.options) ? { ...그룹, options: g.options.map((o) => (o && typeof o === 'object' ? _.omit(o, 빼기) : o)) } : 그룹;
  });
  const 둘째 = JSON.stringify(덜기(안쓰는옵션값));
  if (글자수(둘째) <= 옵션칸최대) return 둘째;
  return JSON.stringify(덜기([...안쓰는옵션값, 'lang_obj']));
};

// 결제가 실패로 끝나면 주문을 만들며 잡아둔 것들을 전부 놓아준다.
//
// 주문을 만들 때 두 가지를 미리 잡는다:
//   재고        결제창을 띄운 사이 남이 사가면 안 되니까
//   사용 포인트 같은 포인트로 두 번 할인받으면 안 되니까(type 10 음수 행)
// 그런데 놓아주는 자리가 없었다. PG 가 거절하거나 설정이 없어 되돌아가면
//   · 재고가 그대로 잠기고 (카드 실패가 반복되면 팔지도 못한 채 품절)
//   · **고객 포인트가 차감된 채 사라진다** (결제는 안 됐는데 포인트만 없어진다)
//
// applyCancelEffects 가 둘 다 처리한다. 실패 시점에는 적립(type 0)이 아직 없으므로
// 회수할 것도 없다 — 같은 함수를 그대로 써도 안전하다.
// response 와 인자 모양이 같아 실패 응답 자리에 그대로 갈아끼운다.
const 결제실패응답 = async (trans_id, req, res, code, msg, data) => {
  await 결제실패정리(trans_id);
  return response(req, res, code, msg, data);
};

// 결제창을 열지 못했을 때 손님에게 보일 문구.
//
// [왜 우리가 정하나] 포스페이는 실패 사유를 **자기 서버의 원문 오류**로 돌려준다.
//   2026-08-28 실제로 온 값:
//     {"error":"SQLSTATE[HY000] [1045] Access denied for user 'overseer'@'10.0.41.191'
//               (using password: YES) (SQL: select * from `merchandises` where `user_id`=2 ...)"}
//   이걸 그대로 message 에 담아 내려보내면 **결제하려던 손님 화면에 SQL 문이 뜬다**
//   (프론트 utils/api.js 가 서버 message 를 그대로 토스트로 띄운다).
//   몰이 고장난 것처럼 보이고, 협력사의 DB 계정명·내부 IP·테이블 구조가 아무에게나 새어 나간다.
//
// [사유를 안 보여줘도 되는 이유] 이 자리는 **결제창을 열기도 전**이다. 손님은 아직 카드번호를
//   넣지 않았다 — '한도 초과' 처럼 손님이 손쓸 수 있는 사유가 나올 수가 없다.
//   여기서 나는 실패는 전부 설정·시스템 문제이고, 손님이 할 수 있는 일은 '나중에 다시' 뿐이다.
//
// 사유는 바로 위 logger.error 로 logs/error 에 30일 남는다 — 진단에 필요한 것은 하나도 안 잃는다.
// 설정 누락(결제모듈 미입력·Base URL 없음)도 같은 자리다. 예전엔 손님 화면에
//   'MID=client_id, 결제키=API키 입력' · 'FORSPAY_API_BASE 설정이 필요합니다' 가 그대로 떴다 —
//   손님은 알 필요도 없고 알아도 할 수 있는 게 없다. 고쳐야 할 사람은 가맹점·본사다.
//   그래서 **사유는 로그에 brand_id 와 함께** 남기고 화면에는 같은 한 문장을 보낸다.
// 페이레터의 결제요청 실패도 같은 단계라 같은 문구를 쓴다.
// ⚠ 헥토·핀트리의 result_msg(승인 거절 사유)는 다르다 — 그때는 손님이 카드번호를 이미 넣었고
//   '한도 초과'처럼 손님이 손쓸 수 있는 사유라서 그대로 보여 준다. 그 자리는 건드리지 말 것.
// ⚠ 협력사 응답 문자열을 이 자리에 다시 끌어다 쓰지 말 것. 검사 scripts/checks/pg-message.mjs 가 막는다.
const 결제시작실패문구 = '결제를 시작할 수 없습니다. 잠시 후 다시 시도해 주세요.';

// 포스페이 승인 전(0)·실패(-1) 주문 — 돌려줄 돈이 없고, 늦은 승인은 거래조회가 살린다. 가맹점은 취소할 일이 없다(포스페이 요청 2026-11-04 ④).
const 결제확인전 = (trx) => Number(trx?.trx_method) === 41 && Number(trx?.trx_status) <= 0;
const 결제확인전문구 = '결제가 완료되지 않은 주문이라 취소할 금액이 없습니다.';

// 포스페이 쪽 취소 합계와 우리가 돌려준 현금을 맞춰 본다(2026-11-20).
//   포스페이 콘솔에서 직접 부분취소하면 웹훅은 「기록만」 하고 주문 줄은 그대로라(forspayCallback),
//   관리자 화면에서 같은 상품을 또 취소하면 포스페이에 남은 금액 안에서 그대로 두 번 환불된다.
//   포스페이 취소 합계 > 우리 현금 환불 합계 → 멈추고 확인하게 한다. 조회가 안 되면 취소도 하지 않는다(어차피 취소 API 도 같은 서버다).
//   반환: { ok: true } 또는 { ok: false, message }
const 포스페이취소대조 = async (trx, 이미현금) => {
  if (Number(trx?.trx_method) !== 41 || !trx?.ord_num) return { ok: true };
  try {
    const creds = await getForspayCreds(trx.brand_id);
    if (!creds?.app_key) return { ok: true };   // 키가 없으면 취소 호출에서 같은 이유로 멈춘다
    // 결제 묶음(여러 곳으로 배송)이면 포스페이 취소 합계는 묶음 전체 것이다 — 우리 쪽도 묶음 전체 환불로 비교한다(2026-11-20).
    if (trx.pay_group) 이미현금 = await 묶음현금환불(await 묶음주문들(trx));
    const { cancelledTotal } = await forspayGetCancelRecords({ app_key: creds.app_key, ord_num: 결제주문번호(trx) });
    const 포스페이 = Number(cancelledTotal) || 0;
    if (포스페이 > (Number(이미현금) || 0)) {
      logger.error(`[취소 대조] 포스페이 취소 합계가 우리 기록보다 큼 trans_id=${trx.id} 포스페이=${포스페이} 우리=${이미현금}`);
      return { ok: false, message: `포스페이에서 이미 ${포스페이.toLocaleString('ko-KR')}원이 취소되어 있습니다(이 화면에서 취소한 금액 ${(Number(이미현금) || 0).toLocaleString('ko-KR')}원). 포스페이 관리자 화면에서 취소 내역을 확인한 뒤 본사에 문의해 주세요. 그대로 취소하면 두 번 환불될 수 있습니다.` };
    }
    return { ok: true };
  } catch (e) {
    logger.error(`[취소 대조] 포스페이 취소 내역 조회 실패 trans_id=${trx?.id}: ${e?.response?.status ?? ''} ${e?.message ?? ''}`);
    return { ok: false, message: '포스페이 취소 내역을 확인하지 못했습니다. 잠시 후 다시 시도해 주세요.' };
  }
};

// 결제창이 알려 준 실패 사유(포스페이 요청 2026-11-04 ④). 손님 브라우저를 거쳐 오는 값이라 **표시용**이다 — 결제 확정에 쓰지 않는다.
// 포스페이가 SQL 원문을 메시지로 보낸 적이 있어(scripts/checks/pg-message.mjs) 시스템 오류처럼 보이면 버리고 코드만 남긴다.
const 결제창코드뜻 = { CANCEL: '손님이 결제창을 닫음', PV999: '손님이 결제를 취소함', PV500: '결제사 통신 오류' };
const 결제창사유정리 = (v) => {
  const s = (typeof v === 'string' ? v : '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
  if (!s || /SQLSTATE|\bSQL\b|\bselect\s|exception|stack|[{}]/i.test(s)) return '';
  return s;
};
const 결제창사유최대 = 3;      // 한 주문에 남기는 사유 줄 수
const 결제창사유유효시간 = 3;  // 주문 후 몇 시간까지 받는가
const 결제창코드꼴 = /^[A-Za-z0-9_-]{1,20}$/;
// 사유를 주문 이력에 한 줄 남기고, 손님 화면에 보여 줄 결제창 문구를 돌려준다. 주문 상태는 바꾸지 않는다.
// PC(결과 화면이 보냄)와 모바일(복귀 주소에 실려 옴)이 함께 쓴다.
const 결제창사유저장 = async (ord, code, message) => {
  if (!ord || !결제창코드꼴.test(code) || ['0000', '0001'].includes(code)) return '';
  const [[trx]] = await readPool.query(
    `SELECT id, brand_id FROM transactions
     WHERE ord_num=? AND trx_method=41 AND trx_status IN (0, -1) AND IFNULL(is_cancel,0)=0 AND IFNULL(is_cancel_trans,0)=0
       AND created_at >= DATE_SUB(NOW(), INTERVAL ? HOUR) ORDER BY id DESC LIMIT 1`, [ord, 결제창사유유효시간]);
  if (!trx) return '';
  const 문구 = 결제창사유정리(message);
  const 머리 = `${code} · `;
  const note = 머리 + (문구 || 결제창코드뜻[code] || '사유 없음');
  const [이전] = await readPool.query(`SELECT note FROM transaction_status_logs WHERE trans_id=? AND kind='pay_fail' ORDER BY id`, [trx.id]);
  const 같은코드 = 이전.filter((r) => String(r.note ?? '').startsWith(머리));
  // 모바일은 복귀 때 서버가 먼저 남기고, 결과 화면이 문구 없이 한 번 더 보낸다 — 그 호출로 줄을 늘리지 않는다.
  // 결제창이 실패 코드(30563 등)를 줬는데 판정이 취소(CANCEL)로 바꾼 경우, 결과 화면이 CANCEL 로 한 번 더 보낸다 — 이미 남긴 줄이 있으면 또 쓰지 않는다.
  if (이전.length < 결제창사유최대 && !이전.some((r) => r.note === note) && (문구 || 같은코드.length === 0) && (code !== 'CANCEL' || 이전.length === 0)) {
    await logTrx({ trans_id: trx.id, brand_id: trx.brand_id, kind: 'pay_fail', actor: { type: 'customer' }, note });
  }
  // 손님에게는 원문이 아니라 뜻으로 묶은 문구를 돌려준다 — 같은 실패가 결제수단마다 다르게 보이지 않게(utils.js/payments/fail-reason.js).
  // 이력에는 위에서 원문을 그대로 남겼다(문의 대응용).
  const 저장문구 = 문구 || 같은코드.map((r) => r.note.slice(머리.length)).reverse()
    .find((m) => m !== '사유 없음' && !Object.values(결제창코드뜻).includes(m));
  return 실패사유분류(code, 저장문구 ?? '').문구;
};

// 결제창이 끝난 뒤 손님 화면에 무엇을 보여 줄지 정한다. 모바일 복귀(forspayReturn)와 PC 팝업 확인(forspayVerify)이 함께 쓴다.
// 예전엔 PC 는 팝업 메시지만 보고 성공·실패를 띄워서, 승인된 결제가 「실패」로(→ 다시 결제), 승인 안 된 결제가 「성공」으로 보일 수 있었다(2026-11-06).
// 결제창이 준 코드(복귀코드원본)는 손님 브라우저를 거친 값이라 **승인 판단에 쓰지 않는다** — 실패·취소 구분과 사유 표시에만.
// 반환 result_cd: '0000' 성공 · '0001' 확인 중 · 결제창 실패 코드 · 'CANCEL' 결제 안 됨 · '9999' 그 밖의 실패
const 포스페이결과판정 = async (trx, { 복귀코드원본 = '', 복귀문구 = '' } = {}) => {
  const ord = String(trx?.ord_num ?? '');
  const creds = await getForspayCreds(trx.brand_id);
  // 포스페이는 결제가 안 된(손님이 결제창에서 취소·뒤로가기한) 주문을 조회하면 409 not_found 를 준다
  // (2026-10-22 운영 확인: 미결제 세션 전부 409 validation.not_found_obj).
  // 그건 '모름'이 아니라 '결제 안 됨'이다 — 확인 중(0001)으로 보내면 취소한 손님이 18초 기다린 뒤
  // "결제 확인이 늦어지고 있습니다"를 본다(10/22 포스몰 실제 2건). 승인 직후 반영이 늦을 수 있어 1.5초 뒤 한 번만 다시 묻는다.
  // 통신 오류·시간초과만 '모름'(0001)으로 둔다.
  let txn = {}; let 조회실패 = false; let 없음 = false;
  const 조회 = async () => {
    try { txn = await forspayGetTransaction({ app_key: creds?.app_key, ord_num: ord, cxl_seq: 0 }); 조회실패 = false; 없음 = false; }
    catch (e) { txn = {}; const st = e?.response?.status; 없음 = st === 409 || st === 404; 조회실패 = !없음; }
  };
  await 조회();
  if (없음) { await new Promise((r) => setTimeout(r, 1500)); await 조회(); }
  const 확정 = txn?.status === 'approved' ? await settleForspayTransaction(trx.id, txn) : false;
  if (확정 || Number(trx.trx_status) >= 5) return { result_cd: '0000', txn };
  // 결제창 결과 코드 — 승인 판단 뒤에만 본다. 문구는 주소로 넘기지 않는다(결과 화면이 서버에서 받아 간다).
  const 복귀코드 = 결제창코드꼴.test(String(복귀코드원본 ?? '')) ? String(복귀코드원본) : '';
  const 복귀실패 = !!복귀코드 && !['0000', '0001'].includes(복귀코드);
  if (복귀실패) {
    try { await 결제창사유저장(ord, 복귀코드, 복귀문구); } catch (e) { logger.error(errText(e)); }
  }
  // 거래조회가 늦거나(시간초과) 아직 승인 전이면 '실패'라고 단정하지 않는다 — 결과 화면이 잠시 더 확인한다(0001).
  // 예전엔 바로 '결제에 실패하였습니다'를 보여 줘서, 실제로는 결제된 손님이 다시 결제(이중결제)할 수 있었다.
  // 결제창은 성공(0000)이라는데 거래가 아직 안 보이는 경우도 '취소'가 아니라 확인 중이다.
  if (조회실패 || (!없음 && !txn?.status) || (없음 && 복귀코드 === '0000') || ['ready', 'pending', 'processing', 'waiting'].includes(String(txn.status))) {
    return { result_cd: '0001', txn };
  }
  // 거래가 없고 결제창이 실패 코드를 줬다 → 그 코드 그대로. 예전엔 전부 CANCEL 이라 잔액부족 같은 실패도 '취소'로 보였다.
  // 단 「결제 취소 또는 결제시간 초과」(카카오페이 30563)처럼 손님이 멈춘 경우는 취소 화면으로,
  // 위챗페이 「결제됐는지 앱에서 확인하라」(9998)는 결과를 모르는 상태라 확인 중(0001)으로 보낸다 — 실패로 보여 주면 다시 결제(이중결제)할 수 있다(2026-11-11).
  if (복귀실패) {
    const 사유분류 = 실패사유분류(복귀코드, 복귀문구);
    return { result_cd: 사유분류.취소 ? 'CANCEL' : 사유분류.확인필요 ? '0001' : 복귀코드, txn };
  }
  // 거래가 아예 없다 = 손님이 결제창을 닫거나 취소했다 → 결과 화면이 '결제가 취소되었습니다'로 보여 준다.
  if (없음) return { result_cd: 'CANCEL', txn };
  return { result_cd: '9999', txn };
};

const 결제실패정리 = async (trans_id) => {
  try {
    await applyCancelEffects(trans_id);
  } catch (e) {
    logger.error('결제 실패 정리 중 오류(응답은 그대로 나간다): ' + (e?.sqlMessage || e?.message || e));
  }
};

// ── 결제금액 서버 재계산 ──────────────────────────────────────────────────────
//
// 예전엔 프론트가 계산한 amount / order_amount 를 그대로 저장하고 PG 에도 그대로 넘겼다.
// 상품 상태 하드블록은 '살 수 있는 상품인가'만 보고 '얼마인가'는 전혀 보지 않았다.
// 즉 브라우저에서 금액만 바꾸면 10만원짜리를 100원에 결제할 수 있었고,
// 그 값이 transaction_orders 에까지 들어가 정산·매출 집계도 오염됐다.
//
// 프론트 공식(front: src/utils/shop-util.js 의 calculatorPrice + makePayData)을 그대로 재현한다:
//   라인 상품가 = (product_sale_price + Σ option_price) * order_count
//   라인 배송비 = 브랜드 배송비 정책이 켜져 있으면 '첫 라인에만' 1회 부과, 아니면 상품별 delivery_fee
//   결제금액    = Σ(라인 상품가 + 라인 배송비) - use_point
//
// 값의 출처를 전부 DB 로 바꾼다 — 상품가·상품별 배송비는 products,
// 옵션가는 product_options(클라이언트가 보낸 option_price 는 쓰지 않는다),
// 배송비 정책은 brands.setting_obj.
// 문자열 옵션({value:'블랙'})은 id 도 가격도 없으므로 0 원으로 본다.
//
// 셀러몰(seller_id > 0)은 상품가 자리에 셀러 판매가(seller_products.seller_price)를 쓴다.
// 셀러몰 화면은 목록·상세 모두 seller_price 로 product_sale_price 를 덮어써 보여준다
// (product.controller 목록·상세의 '셀러몰: seller_price 로 덮어쓰기'). 여기서 본사가만 보면
// 셀러가 ≠ 본사가인 셀러몰 주문이 전부 '결제금액이 변경되었습니다' 로 거절된다 — 2026-08-07
// 재계산 도입 이후 thegrazia(74) 셀러몰이 이 상태였다(2026-10-10 발견).
// 화면과 같은 규칙: 셀러가 행이 없으면 본사가 그대로.
// 배송지(zonecode·addr·country_code)를 받으면 제주·도서산간 추가배송비를 더한다(utils.js/island-fee.js, 2026-11-12).
//   설정 안 한 몰은 0원이라 예전과 같다. 「배송 안 함」 지역이면 { blocked: true, region } 을 돌려준다.
const recalcOrderAmount = async (brand_id, products, use_point, seller_id = 0, 배송지 = null) => {
  const lines = Array.isArray(products) ? products : [products];

  const product_ids = [...new Set(
    lines.map((p) => parseInt(p?.id)).filter((v) => Number.isInteger(v) && v > 0)
  )];
  if (product_ids.length === 0) return null;

  const ph = product_ids.map(() => '?').join(',');
  let rows = await readPool.query(
    `SELECT id, product_sale_price, delivery_fee FROM products WHERE id IN (${ph})`,
    product_ids
  );
  const productById = new Map(rows[0].map((r) => [parseInt(r.id), r]));
  if (Number(seller_id) > 0) {
    const [srows] = await readPool.query(
      `SELECT product_id, seller_price FROM seller_products
        WHERE seller_id=? AND is_delete=0 AND product_id IN (${ph})`,
      [Number(seller_id), ...product_ids]
    );
    for (const r of srows) {
      const p = productById.get(parseInt(r.product_id));
      if (p && r.seller_price != null) p.product_sale_price = r.seller_price;
    }
  }

  // 주문에 실린 옵션 id 를 모아 실제 가격을 한 번에 읽는다.
  const option_ids = [...new Set(
    lines.flatMap((p) => (p?.groups ?? []).flatMap((g) => (g?.options ?? [])
      .map((o) => parseInt(o?.id)).filter((v) => Number.isInteger(v) && v > 0)))
  )];
  // 옵션 id 가 '그 상품의 옵션'인지까지 확인한다.
  //
  // 예전엔 id 만 보고 가격을 읽었다. 그래서 다른 상품(심지어 다른 가맹점)의 옵션 id 를
  // 실어 보내면 그 옵션 가격이 그대로 적용됐다. 변동가가 음수인 옵션을 붙이면
  // 결제금액을 임의로 깎을 수 있다(관리자 폼이 음수 변동가를 막지 않는다).
  // 삭제된 옵션·그룹도 함께 걸러낸다.
  let optionPriceById = new Map();   // `${product_id}:${option_id}` -> 가격
  if (option_ids.length > 0) {
    const oph = option_ids.map(() => '?').join(',');
    let orows = await readPool.query(
      `SELECT o.id, o.option_price, g.product_id
         FROM product_options o
         JOIN product_option_groups g ON g.id = o.group_id
        WHERE o.id IN (${oph}) AND o.is_delete = 0 AND g.is_delete = 0`,
      option_ids
    );
    optionPriceById = new Map(orows[0].map(
      (r) => [`${parseInt(r.product_id)}:${parseInt(r.id)}`, Number(r.option_price) || 0]
    ));
  }

  // 조합형(option_mode=1) 상품은 조합마다 추가금이 따로다.
  // 이걸 빼먹으면 '분홍/M +5,000' 을 고른 주문이 5,000원 싸게 결제된다(가맹점 손실).
  //
  // ⚠ 새 컬럼·새 테이블이라 마이그레이션 전이면 쿼리가 터진다.
  //   여기서 던지면 recalc 가 통째로 죽어 **결제가 전부 막힌다**.
  //   못 읽으면 조합 추가금 0 원 = 개편 전과 똑같이 동작한다.
  let optionModeById = new Map();   // product_id -> 0|1
  let comboPriceByKey = new Map();  // `${product_id}:${combo_key}` -> add_price
  let groupTypeByOption = new Map();// `${product_id}:${option_id}` -> 0|1
  try {
    const [mrows] = await readPool.query(
      `SELECT id, option_mode FROM products WHERE id IN (${ph})`, product_ids);
    optionModeById = new Map(mrows.map((r) => [parseInt(r.id), parseInt(r.option_mode) || 0]));

    const [crows] = await readPool.query(
      `SELECT product_id, combo_key, add_price FROM product_option_combinations
        WHERE product_id IN (${ph}) AND is_delete=0`, product_ids);
    comboPriceByKey = new Map(crows.map(
      (r) => [`${parseInt(r.product_id)}:${r.combo_key}`, Number(r.add_price) || 0]));

    if (option_ids.length > 0) {
      const oph2 = option_ids.map(() => '?').join(',');
      const [grows] = await readPool.query(
        `SELECT o.id, g.product_id, g.group_type FROM product_options o
           JOIN product_option_groups g ON g.id = o.group_id
          WHERE o.id IN (${oph2}) AND o.is_delete=0 AND g.is_delete=0`, option_ids);
      groupTypeByOption = new Map(grows.map(
        (r) => [`${parseInt(r.product_id)}:${parseInt(r.id)}`, parseInt(r.group_type) || 0]));
    }
  } catch (e) {
    logger.error('조합형 금액 조회 실패(추가금 0원으로 진행): ' + (e?.sqlMessage || e?.message || e));
  }

  // 브랜드 배송비 정책 (front: getBrandShipping 과 동일 규칙)
  let brand = await readPool.query(`SELECT setting_obj FROM brands WHERE id=?`, [brand_id ?? 0]);
  let setting = {};
  try { setting = JSON.parse(brand[0][0]?.setting_obj ?? '{}'); } catch (e) { setting = {}; }
  const shipBase = parseInt(setting.delivery_fee_default || 0) || 0;
  const shipFreeMin = parseInt(setting.free_ship_min || 0) || 0;
  const shipActive = shipBase > 0 || shipFreeMin > 0;

  // 1) 라인별 상품가(배송비 제외)
  const merchByIdx = [];
  let merchTotal = 0;
  for (let i = 0; i < lines.length; i++) {
    const p = productById.get(parseInt(lines[i]?.id));
    if (!p) return null; // 없는 상품 — 호출부의 상태 하드블록이 이미 걸러내지만 방어

    let optionPrice = 0;
    // 같은 옵션 id 를 여러 그룹에 중복해 보내면 그만큼 중복 가산·감산됐다.
    // 라인 안에서 한 번만 센다. 그리고 그 라인 상품에 속한 옵션만 인정한다 —
    // 남의 상품 옵션 id 는 가격 0 으로 무시된다(주문 자체는 상태 하드블록이 따로 본다).
    const counted = new Set();
    const line_product_id = parseInt(lines[i]?.id);
    const 조합형 = optionModeById.get(line_product_id) === 1;
    // 추가상품 줄(addon_line=1) — 네이버·카페24처럼 추가상품은 제 줄·제 수량이다(2026-09-09).
    //   · 상품가는 안 붙는다. 그 줄의 추가상품 옵션 가격 × 수량뿐이다.
    //   · 추가상품(group_type=1)이 아닌 옵션이 실려 오면 통째로 거부한다 — 필수옵션을 이 줄에
    //     실어 상품가 없이 사는 길을 막는다.
    //   · 같은 주문에 그 상품의 본상품 줄이 있어야 한다(아래에서 본다). 추가상품만 주문은 안 된다.
    const 추가상품줄 = Number(lines[i]?.addon_line) === 1;
    const 선택옵션ids = [];
    for (const g of (lines[i]?.groups ?? [])) {
      for (const o of (g?.options ?? [])) {
        const oid = parseInt(o?.id);
        if (!(Number.isInteger(oid) && oid > 0)) continue;
        if (counted.has(oid)) continue;
        counted.add(oid);
        const 종류 = groupTypeByOption.get(`${line_product_id}:${oid}`) ?? 0;
        if (추가상품줄 && 종류 !== 1) return null;
        // 조합형 상품의 **선택옵션**은 개별 가격이 아니라 조합 추가금으로 값이 매겨진다.
        // 추가상품(종류 1)은 조합과 무관하게 늘 개별 가격이 붙는다.
        if (조합형 && 종류 === 0) { 선택옵션ids.push(oid); continue; }
        optionPrice += (optionPriceById.get(`${line_product_id}:${oid}`) ?? 0);
      }
    }
    // 추가상품 줄인데 추가상품이 하나도 안 실렸으면 값이 0인 빈 줄이다 — 거부한다.
    if (추가상품줄 && counted.size === 0) return null;
    if (조합형 && 선택옵션ids.length > 0) {
      const key = [...new Set(선택옵션ids)].sort((a, b) => a - b).join('-');
      optionPrice += (comboPriceByKey.get(`${line_product_id}:${key}`) ?? 0);
    }
    const count = parseInt(lines[i]?.order_count);
    if (!Number.isInteger(count) || count <= 0) return null;

    const lineMerch = ((추가상품줄 ? 0 : (Number(p.product_sale_price) || 0)) + optionPrice) * count;
    merchByIdx[i] = lineMerch;
    merchTotal += lineMerch;
  }

  // 추가상품 줄은 같은 주문에 그 상품의 본상품 줄이 있어야 한다.
  // 본상품을 지우고 추가상품만 남긴 주문(소스만 1,500원)은 받지 않는다 — 화면도 같은 규칙으로 걷어낸다.
  for (const l of lines) {
    if (Number(l?.addon_line) !== 1) continue;
    const 본상품있음 = lines.some((m) => Number(m?.addon_line) !== 1 && parseInt(m?.id) === parseInt(l?.id));
    if (!본상품있음) return null;
  }

  // 2) 배송비 — 정책이 켜져 있으면 주문단위로 첫 라인에 1회
  const shipFee = shipActive
    ? ((shipFreeMin > 0 && merchTotal >= shipFreeMin) ? 0 : shipBase)
    : 0;

  // 3) 제주·도서산간 추가배송비 — 주문당 한 번, 첫 본상품 줄의 배송비에 얹는다(무료배송이어도 붙는다).
  //    줄 배송비에 합쳐 두면 전체취소 환불(cancel.js 총배송비)이 그대로 맞는다. 얼마가 추가비인지는 주문(island_fee)에 따로 남긴다.
  const 섬 = 배송지 ? 추가배송비(배송지, setting) : { region: 'normal', fee: 0, blocked: false };
  if (섬.blocked) return { blocked: true, region: 섬.region };
  const 섬줄 = 추가비줄(lines);

  let amount = 0;
  const expectedLines = [];
  for (let i = 0; i < lines.length; i++) {
    const p = productById.get(parseInt(lines[i]?.id));
    // 상품별 배송비(정책 안 쓰는 몰)는 본상품 줄에만 붙는다 — 추가상품 줄에 또 붙으면 배송비가 두 번이다.
    const lineDelivery = (shipActive
      ? (i === 0 ? shipFee : 0)
      : (Number(lines[i]?.addon_line) === 1 ? 0 : (Number(p.delivery_fee) || 0)))
      + (i === 섬줄 ? 섬.fee : 0);
    const order_amount = merchByIdx[i] + lineDelivery;
    amount += order_amount;
    expectedLines.push({ id: parseInt(lines[i]?.id), order_amount, delivery_fee: lineDelivery });
  }

  const point = Math.max(0, parseInt(use_point) || 0);
  return { amount: amount - point, lines: expectedLines, merchTotal, usedPoint: point, island: { region: 섬.region, fee: 섬.fee },
    // 주문할 때의 배송비 규칙 — 주문에 남겨 부분취소가 이 값으로 배송비를 판단한다(cancel.js 배송비규칙, 2026-11-20)
    shipPolicy: { base: shipBase, free_min: shipFreeMin } };
};

// ── 여러 곳으로 배송(2026-11-20) ────────────────────────────────────────────
//
// 결제는 한 번(포스페이 주문번호 G), 주문은 배송지마다 따로 만든다 — 가맹점 화면의 송장·상태·취소가
// 지금처럼 주문 한 줄씩 돌게. 묶음 규칙은 utils.js/pay-group.js.
// 사장님 결정(11/20): 최대 10곳 · 무료배송 기준은 배송지별(그 배송지 상품 합으로) · 제주·도서산간 추가비도 그 배송지에만 ·
//   비회원도 · 「선물하기」라고 부르지 않는다(주문서 단추는 「여러 곳으로 배송」).
// 막는 것: 포스페이(41)가 아닌 결제 · 포인트 사용(묶음 환불을 현금으로만 세기 위해) · 해외 배송지 · 셀러몰.
// 배송지 목록은 JSON 한 칸(destinations_json)으로 받는다 — 폼 칸으로 풀면 10곳 × 상품 줄 × 옵션 칸이라
//   서버의 요청당 칸 한도(multer parts 500)에 걸린다.
const 여러곳읽기 = (body) => {
  try {
    const v = typeof body?.destinations_json === 'string' ? JSON.parse(body.destinations_json) : null;
    return Array.isArray(v) ? v : null;
  } catch (e) { return null; }
};

async function 여러곳주문(req, res, ctx) {
  const { brand_id, user_id, password, ord_num, amount, item_name, buyer_name, buyer_phone, pay_method, trx_method, seller_id, use_point, decode_dns } = ctx;
  const 목록 = 여러곳읽기(req.body);
  if (!목록) return response(req, res, -100, "배송지 정보를 읽지 못했습니다. 주문서를 새로고침한 뒤 다시 시도해 주세요.", false);
  if (목록.length < 2 || 목록.length > 묶음최대) return response(req, res, -100, `여러 곳으로 배송은 2곳에서 ${묶음최대}곳까지 가능합니다.`, false);
  if (Number(trx_method) !== 41) return response(req, res, -100, "여러 곳으로 배송은 이 결제수단으로 할 수 없습니다.", false);
  if (Number(seller_id) > 0) return response(req, res, -100, "이 쇼핑몰에서는 여러 곳으로 배송할 수 없습니다.", false);
  if ((parseInt(use_point) || 0) > 0) return response(req, res, -100, "여러 곳으로 배송할 때는 포인트를 사용할 수 없습니다.", false);
  if (!(await hasColumn('transactions', 'pay_group'))) return response(req, res, -100, "여러 곳으로 배송을 준비 중입니다. 잠시 후 다시 시도해 주세요.", false);
  // 기본은 켜짐(사장님 2026-11-20). 몰 설정에서 명시적으로 끈 몰(multi_ship=0)만 막는다(기본설정 › 배송비설정 탭).
  {
    const [[b]] = await readPool.query(`SELECT setting_obj FROM brands WHERE id=?`, [brand_id]);
    let s = {}; try { s = JSON.parse(b?.setting_obj ?? '{}'); } catch (e) { s = {}; }
    if ([0, '0', false, 'false'].includes(s?.multi_ship)) return response(req, res, -100, "이 쇼핑몰에서는 여러 곳으로 배송할 수 없습니다.", false);
  }

  // 배송지마다 금액을 서버가 다시 계산한다(무료배송·제주 추가비 모두 배송지별)
  const 곳 = [];
  for (let k = 0; k < 목록.length; k++) {
    const d = 목록[k] ?? {};
    const 이름 = String(d.receiver ?? '').trim();
    const 전화 = String(d.addr_phone ?? '').trim();
    const 우편 = String(d.zonecode ?? '').trim();
    const 주소 = String(d.addr ?? '').trim();
    if (!이름 || !전화 || !우편 || !주소) return response(req, res, -100, `${k + 1}번째 배송지의 받는 분·연락처·주소를 모두 입력해 주세요.`, false);
    if (이름너무김(이름)) return response(req, res, -100, `${k + 1}번째 배송지의 받는 분 이름은 50자 이내로 입력해 주세요.`, false);
    const 줄 = (Array.isArray(d.products) ? d.products : []).filter((p) => (parseInt(p?.order_count) || 0) > 0);
    if (!줄.length) return response(req, res, -100, `${k + 1}번째 배송지에 보낼 상품이 없습니다.`, false);
    const expected = await recalcOrderAmount(brand_id, 줄, 0, 0, { zonecode: 우편, addr: 주소, country_code: 'KR', country_name: null });
    // null = 없는 상품·잘못된 옵션·본상품 없이 추가상품만(배송지마다 같은 규칙)
    if (!expected) return response(req, res, -100, `${k + 1}번째 배송지의 상품 정보가 올바르지 않습니다. 추가상품은 본상품과 같은 곳으로 보내 주세요.`, false);
    if (expected.blocked) {
      return response(req, res, -100, `${k + 1}번째 배송지: ` + (expected.region === 'jeju'
        ? "이 쇼핑몰은 제주 지역으로 배송하지 않습니다." : "이 쇼핑몰은 도서산간 지역으로 배송하지 않습니다."), false);
    }
    for (let i = 0; i < 줄.length; i++) {
      줄[i].order_amount = expected.lines[i]?.order_amount ?? 0;
      줄[i].delivery_fee = expected.lines[i]?.delivery_fee ?? 0;
      줄[i].seller_id = 0;
    }
    곳.push({ d: { receiver: 이름, addr_phone: 전화, zonecode: 우편, addr: 주소, detail_addr: String(d.detail_addr ?? '').slice(0, 200),
      delivery_memo: d.delivery_memo ? String(d.delivery_memo).slice(0, 255) : null }, 줄, expected });
  }
  const 합계 = 곳.reduce((s, x) => s + x.expected.amount, 0);
  const client_amount = parseInt(amount);
  if (!Number.isInteger(client_amount) || client_amount !== 합계) {
    logger.error(`[pay.ready·여러곳] 결제금액 불일치 brand=${brand_id} client=${amount} server=${합계}`);
    return response(req, res, -100, "결제금액이 변경되었습니다. 주문서를 새로고침한 뒤 다시 시도해 주세요.", false);
  }

  // 결제 전 검사는 모든 배송지 줄을 합쳐서(재고는 같은 상품을 합산한다)
  const 모든줄 = 곳.flatMap((x) => x.줄);
  // 구매 가능 상태(0 판매중, 3 새상품) — ready 의 상태 하드블록은 products 칸을 보는데 여러 곳 배송은 그 칸이 비어 있다
  {
    const ids = [...new Set(모든줄.map((p) => parseInt(p?.id)).filter((v) => Number.isInteger(v) && v > 0))];
    const [상태] = await readPool.query(`SELECT id, status FROM products WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
    const 있는 = new Set(상태.map((r) => parseInt(r.id)));
    if (상태.some((r) => !(r.status == 0 || r.status == 3)) || ids.some((id) => !있는.has(id))) {
      return response(req, res, -100, "구매할 수 없는 상품이 포함되어 있습니다. (품절/판매중단)", false);
    }
  }
  try {
    const 빠진옵션 = await findMissingRequiredOption(모든줄);
    if (빠진옵션) return response(req, res, -100, `${빠진옵션} 을(를) 선택해 주세요.`, false);
    const 한정 = await checkPurchaseLimit(user_id, 모든줄);
    if (!한정.ok) return response(req, res, -100, 한정.message, false);
    const 부족 = await checkStock(모든줄);
    if (!부족.ok) return response(req, res, -100, 부족.message, false);
    const 빠진항목 = await findMissingOrderFormField(모든줄);
    if (빠진항목) return response(req, res, -100, `${빠진항목}을(를) 입력해 주세요.`, false);
  } catch (e) {
    logger.error('주문 사전검사 실패(무시하고 진행): ' + (e?.sqlMessage || e?.message || e));
  }

  // 결제 주문번호 G — 묶음 주문번호(G-2 … G-10)가 칸(100자)에 들어가게 60자로 자른다
  const G = String(ord_num || `FS${Date.now()}`).replace(/[^a-zA-Z0-9]/g, '').slice(0, 60);
  {
    const 번호 = 곳.map((_, k) => 묶음주문번호(G, k + 1));
    const [[dup]] = await readPool.query(`SELECT id FROM transactions WHERE ord_num IN (${번호.map(() => '?').join(',')}) AND is_cancel=0 LIMIT 1`, 번호);
    if (dup) return response(req, res, -100, "주문번호가 중복되었습니다. 다시 시도해 주세요.", false);
  }

  const 만든 = [];
  const 정리 = async () => { for (const id of 만든) { try { await 결제실패정리(id); } catch (e) { /* 이미 로그 */ } } };
  try {
    const 공통 = {
      brand_id, user_id, password: hashOrderPassword(password), item_name, buyer_name, buyer_phone,
      trx_method, use_point: 0, seller_id: 0, pay_group: G,
      ...(pay_method ? { pay_method } : {}),
      ...((await hasColumn('transactions', 'country_code')) ? { country_code: 'KR', country_name: null, city: null, state_region: null } : {}),
    };
    const 섬칸 = await hasColumn('transactions', 'island_fee');
    const 규칙칸 = await hasColumn('transactions', 'ship_policy');
    const 메모칸 = await hasColumn('transactions', 'delivery_memo');
    for (let k = 0; k < 곳.length; k++) {
      const { d, 줄, expected } = 곳[k];
      let obj = {
        ...공통,
        ord_num: 묶음주문번호(G, k + 1),
        amount: expected.amount,
        addr: d.addr, detail_addr: d.detail_addr, receiver: d.receiver, receiver_phone: d.addr_phone, zonecode: d.zonecode,
        ...(메모칸 ? { delivery_memo: d.delivery_memo } : {}),
        ...(섬칸 ? { island_region: ['jeju', 'island'].includes(expected.island?.region) ? expected.island.region : null, island_fee: Number(expected.island?.fee) || 0 } : {}),
        ...(규칙칸 && expected.shipPolicy ? { ship_policy: JSON.stringify(expected.shipPolicy) } : {}),
      };
      obj = encForSave('transactions', obj);
      const result = await insertQuery(`${table_name}`, obj);
      const tid = result?.insertId;
      if (!tid) throw new Error('주문 저장 실패');
      만든.push(tid);
      const 행 = 줄.map((p) => [tid, parseInt(p?.id), p?.order_name, parseInt(p?.order_amount), parseInt(p?.order_count),
        옵션칸맞추기(p?.groups), (isNaN(p?.delivery_fee) ? 0 : p?.delivery_fee), 0, 0, 0]);
      await writePool.query(
        `INSERT INTO transaction_orders (trans_id, product_id, order_name, order_amount, order_count, order_groups, delivery_fee, seller_id, seller_trx_fee, seller_trx_fee_type) VALUES ?`,
        [행]);
      try { await saveOrderFormValues(tid, 줄); } catch (e) { logger.error('order_form save failed: ' + (e?.message ?? e)); }
      let 재고 = true;
      try { 재고 = await decreaseStock(tid, 줄); } catch (e) { logger.error('재고 차감 실패(주문은 그대로 진행): ' + (e?.sqlMessage || e?.message || e)); }
      if (재고 === false) {
        await 정리();
        return response(req, res, -100, "재고가 부족하여 주문할 수 없습니다. 수량을 확인해 주세요.", false);
      }
    }
  } catch (e) {
    logger.error(`[pay.ready·여러곳] 주문 저장 실패 brand=${brand_id} 묶음=${G}: ${errText(e)}`);
    await 정리();
    return response(req, res, -100, 결제시작실패문구, false);
  }

  // 포스페이 결제창 — 묶음 합계로 한 번
  const 진단 = { method: '(미정)', pg_method_id: '-', route: '-', provider: '(자동)', app_key_len: 0 };
  let 대분류다시확인 = () => {};
  try {
    const creds = await getForspayCreds(brand_id);
    진단.app_key_len = String(creds?.app_key ?? '').length;
    if (!creds?.app_key || !FORSPAY_API_BASE || FORSPAY_API_BASE.includes('REPLACE')) {
      logger.error(`[forspay·여러곳] 결제모듈·Base URL 설정 누락 — brand_id=${brand_id}`);
      await 정리();
      return response(req, res, -100, 결제시작실패문구, false);
    }
    const fsMethod = getForspayMethod(pay_method) || getForspayMethod('card');
    진단.method = fsMethod?.key ?? '(없음)'; 진단.pg_method_id = fsMethod?.pg_method_id ?? '-'; 진단.route = fsMethod?.route ?? '-';
    if (fsMethod?.pending) { await 정리(); return response(req, res, -100, '아직 준비 중인 결제수단입니다. 다른 방법으로 결제해 주세요.', false); }
    if (fsMethod?.key === 'link') {
      const 링크 = await 링크결제시작({ req, creds, brand_id, trans_ids: 만든, pay_ord: G, amount: 합계, item_name, buyer_name });
      if (!링크.ok) { await 정리(); return response(req, res, -100, 링크.message, false); }
      return response(req, res, 100, "success", { id: 만든[0], group_count: 만든.length, ...링크.data });
    }
    const routedProvider = creds?.method_provider?.[fsMethod.key];
    const fsProvider = (routedProvider !== undefined && routedProvider !== null && String(routedProvider).trim() !== '') ? routedProvider : creds.pg_provider_id;
    진단.provider = fsProvider ?? '(자동)';
    대분류다시확인 = () => { 실패후대분류다시확인(brand_id, creds.app_key, fsMethod).catch(() => {}); };
    const front_url = (req.body.front_url || "").toString().trim();
    const backBase = `${req.protocol}://${req.get('host')}`;
    const return_url = `${backBase}/api/pays/forspay/return?front=${encodeURIComponent(front_url)}&trans=${만든[0]}&ord=${encodeURIComponent(G)}`;
    const requested_mode = (process.env.FORSPAY_CHECKOUT_MODE === 'forspay_ui') ? 'forspay_ui' : 'direct_pg_ui';
    const session = await forspayCreateSession({
      app_key: creds.app_key, amount: 합계, item_name: item_name || '상품', buyer_name, ord_num: G,
      pg_method_id: fsMethod.pg_method_id, route: fsMethod.route, foreign_method: fsMethod.foreign_method, pg_provider_id: fsProvider,
      return_url, user_agent: req.body.user_agent || 'WP', buyer_phone, buyer_email: req.body.buyer_email, billaddrcity: req.body.billaddrcity,
      checkout_mode: requested_mode,
    });
    if (session?.embed?.popup_url) {
      return response(req, res, 100, "success", { id: 만든[0], group_count: 만든.length, checkout_mode: 'forspay_ui', order_code: session?.order_code,
        popup_url: session.embed.popup_url, init_payload: session.embed.init_payload });
    }
    let launch_page_url = session?.launch_page_url;
    if (!launch_page_url && session?.order_code) {
      const launched = await forspayGetLaunch({ app_key: creds.app_key, order_code: session.order_code, return_url, user_agent: req.body.user_agent || 'WP' });
      launch_page_url = launched?.launch_page_url;
    }
    if (!launch_page_url) {
      logger.error(`[forspay·여러곳] launch_page_url 없음 — resp=${JSON.stringify(session)}`);
      대분류다시확인();
      await 정리();
      return response(req, res, -100, 거절안내(거절코드(session)) ?? 결제시작실패문구, false);
    }
    return response(req, res, 100, "success", { id: 만든[0], group_count: 만든.length, checkout_mode: 'direct_pg_ui', order_code: session?.order_code, launch_page_url });
  } catch (e) {
    logger.error('[forspay·여러곳] 세션 생성 실패'
      + ` brand_id=${brand_id} 묶음=${G} 곳=${만든.length} amount=${합계} method=${진단.method} pg_method_id=${진단.pg_method_id}`
      + ` route=${진단.route} pg_provider_id=${진단.provider} app_key_len=${진단.app_key_len} ${errText(e)}`);
    대분류다시확인();
    await 정리();
    return response(req, res, -100, 거절안내(거절코드(e?.response?.data)) ?? 결제시작실패문구, false);
  }
}

// 프록시(nginx) 한 단을 믿도록 설정돼 있어(trust proxy 1) req.ip 가 실제 접속 IP 다.
const 요청IP = (req) => String(req?.ip ?? '').replace(/^::ffff:/, '');
const 결과통지허용IP = (req) => {
  const 허용 = String(process.env.PAY_RESULT_ALLOW_IPS ?? '').split(',').map((v) => v.trim()).filter(Boolean);
  return 허용.length > 0 && 허용.includes(요청IP(req));
};
const payCtrl = {

  ready: async (req, res, next) => {
    //인증결제
    // ⚠ trans_id 를 try 밖에 둔다. catch 에서 재고를 놓아주려면 여기서 보여야 한다
    //   (try 안에 let 으로 두면 catch 에서 ReferenceError 가 난다).
    let island = null;   // 제주·도서산간 추가배송비 판정(recalcOrderAmount)
    let shipPolicy = null;   // 주문할 때의 배송비 규칙(recalcOrderAmount)
    let trans_id = 0;
    try {
      const decode_user = checkLevel(req.cookies.token, 0, res);
      const decode_dns = checkDns(req.cookies.dns);
      const { trx_type } = req.params;
      let {
        brand_id,
        user_id = 0,
        password = "",
        ord_num,
        amount,
        item_name,
        addr,
        detail_addr,
        products = [],
        buyer_name,
        buyer_phone,
        pay_method,        // 포스페이: 구매자가 고른 결제수단 키(card/bank/kakaopay/…)
        receiver,          // 배송지 받는사람
        delivery_memo = null,  // 배송 요청사항(고객 입력) — 컬럼이 없으면 저장을 건너뛴다
        addr_phone,        // 배송지 연락처
        zonecode,          // 우편번호
        // 해외배송. 주소록 행은 나중에 수정·삭제될 수 있으므로
        // '그때 어디로 보내기로 했는지'는 주문 자체에 박아 둔다.
        country_code = 'KR',
        country_name = null,   // 고객이 직접 적은 나라 이름(코드 컬럼은 VARCHAR(2))
        city = null,
        state_region = null,
        mid,
        tid,
        pay_key,
        trx_method,
        virtual_bank_code = "",
        virtual_acct_num = "",
        virtual_acct_issued_seq = "",
        bank_code = "",
        acct_num = "",
        use_point = 0,
        seller_id = 0,
        seller_amount,
        agent_amount,
        have_brother
      } = req.body;

      // ── 주문 주체와 브랜드는 서버가 확정한다 ──────────────────────────────
      //
      // 예전엔 이 함수가 decode_user·decode_dns 를 선언만 하고 한 번도 쓰지 않았다.
      // brand_id 와 user_id 를 req.body 에서 그대로 받아 그대로 INSERT 했고,
      // 포인트 잔액 검사(SELECT SUM(point) FROM points WHERE user_id=?)와
      // 차감 원장(points 에 음수 행 insert)까지 전부 body 의 user_id 를 썼다.
      //
      // 그래서 남의 user_id 를 실어 보내면 **그 사람 포인트로 내 주문을 할인받고
      // 그 사람 잔액이 깎였다.** brand_id 도 마음대로 지정해 다른 가맹점 장부에
      // 주문을 꽂을 수 있었다.
      //
      // 프론트가 보내는 값은 원래 themeDnsData.id 와 로그인 유저 id 다
      // (views/shop/order/OrderSheet.js:105-106). 즉 서버가 스스로 아는 값과 같아서
      // 정상 주문에는 아무 영향이 없다.
      //
      // 비회원 주문은 user_id=0 이 정상이다(비회원은 포인트를 쓸 수 없게 아래에서 막는다).
      // dns 쿠키는 JWT 서명본이라 위조할 수 없고, 스토어프론트는 페이지 로드마다
      // /api/domain 으로 발급받는다(front: components/settings/SettingsContext.js:155).
      user_id = Number(decode_user?.id) > 0 ? Number(decode_user.id) : 0;
      if (!(Number(decode_dns?.id) > 0)) {
        return response(req, res, -100, "잘못된 접근입니다. 페이지를 새로고침한 뒤 다시 시도해 주세요.", false);
      }
      brand_id = Number(decode_dns.id);
      // 셀러도 서버가 정한다 — 셀러몰 호스트(users.dns)로 들어왔을 때만 dns 토큰에 seller_id 가 실린다
      // (domain.controller). body 값을 믿으면 아무 셀러 id 나 실어 보내 셀러가로 사거나
      // 남의 셀러에게 수수료를 붙일 수 있다. 줄마다 실린 seller_id(정산 스냅샷)도 같은 값으로 맞춘다.
      seller_id = Number(decode_dns?.seller_id) > 0 ? Number(decode_dns.seller_id) : 0;
      // thegrazia(74)는 셀러몰에서만 판다 — 본사 사이트에서는 결제하지 않는다(2026-10-10 사장님 확인).
      // 예전엔 demo-4 구매 버튼의 화면 검사뿐이라 본몰(demo-9)·주문서로는 그대로 결제됐다.
      if (brand_id == 74 && !(seller_id > 0)) {
        return response(req, res, -100, "본사페이지에서는 결제가 진행되지 않습니다.", false);
      }
      // thegrazia(74)는 해외직구라 주문마다 개인통관고유부호가 있어야 통관된다.
      // 예전엔 가입할 때만 받아(users.unipass) 주문 화면에서는 확인하지 않았고, 고칠 화면도 없어
      // 번호 없는 회원은 살 수 없거나(demo-4) 번호 없이 결제됐다(demo-9·공용 주문서).
      // 주문서가 받은 번호를 검사하고, 회원정보와 다르면 회원정보에 저장한다 —
      // 관리자 주문목록의 통관부호 열(users.unipass)이 그대로 이 값을 보여준다.
      if (brand_id == 74) {
        if (!(user_id > 0)) {
          return response(req, res, -100, "로그인 후 주문해 주세요.", false);
        }
        const [[회원]] = await readPool.query(`SELECT unipass FROM users WHERE id=?`, [user_id]);
        const 통관부호 = String(req.body?.unipass || 회원?.unipass || '').replace(/\s/g, '').toUpperCase();
        if (!/^P\d{12}$/.test(통관부호)) {
          return response(req, res, -100, "개인통관고유부호를 정확히 입력해 주세요. (P로 시작하는 13자리)", false);
        }
        if (통관부호 !== String(회원?.unipass ?? '')) {
          await writePool.query(`UPDATE users SET unipass=? WHERE id=?`, [통관부호, user_id]);
        }
      }
      // ⚠ 남은 것: 아래 상품 상태 검사(SELECT id, status FROM products WHERE id IN (...))와
      //   recalcOrderAmount 의 상품 조회에는 아직 브랜드 스코프가 없다. 다른 브랜드 상품 id 를
      //   섞어 보내면 이 브랜드 주문에 그 상품이 들어간다(금액은 실제 상품 행에서 재계산하므로
      //   금전 손실은 없다). 셀러·위탁 상품이 상위 브랜드 소속인 경우가 있어 스코프를 좁히면
      //   정상 주문을 막을 수 있어 확인 후 별도로 처리한다.

      if (trx_type == 'auth') {
        trx_method = 2;
      } else if (trx_type == 'hand') {
        trx_method = 1;
      } else if (trx_type == 'hand_fintree') {
        trx_method = 3;
      } else if (trx_type == 'auth_fintree') {
        trx_method = 4;
      } else if (trx_type == 'virtual') {
        trx_method = 10;
      } else if (trx_type == 'gift_certificate') {
        trx_method = 11;
      } /*else if (trx_type == 'hand_weroute') {
        trx_method = 20;
      }*/ else if (trx_type == 'auth_weroute') {
        trx_method = 21;
      } else if (trx_type == 'card_hecto') {
        trx_method = 30;
      } else if (trx_type == 'phone_hecto') {
        trx_method = 31;
      } else if (trx_type == 'card_payletter') {
        trx_method = 40;
      } else if (trx_type == 'auth_forspay') {
        trx_method = 41;
      } else {
        //console.log(trx_type);
        return response(req, res, -100, "잘못된 결제타입 입니다.", false)
      }
      // 이 몰에 등록된 결제모듈로만 주문을 받는다(payment_modules.trx_type = trx_method).
      // 예전엔 주소의 trx_type 만 보고 받아서, 어느 몰에서든 /pays/ready/auth_fintree 를 부를 수 있었다 —
      // 그 경로는 저장할 때부터 결제완료(5)로 넣고 PG 실패 시에도 5 가 남아, 돈 안 낸 주문이 결제완료로 보였다.
      // 2026-10-19 운영 확인: 최근 90일 주문은 전부 등록된 모듈로 들어왔다(어긋난 건 0).
      {
        // 화면이 고른 모듈(payment_modules.id)이 이 몰·이 결제수단 것이면 그것을, 아니면 그 수단의 마지막 모듈을 쓴다.
        const 고른모듈 = Number(req.body?.payment_modules?.id) || 0;
        const [[모듈]] = await readPool.query(
          `SELECT id, pay_key, mid, tid FROM payment_modules WHERE brand_id=? AND trx_type=? ORDER BY (id=?) DESC, id DESC LIMIT 1`,
          [brand_id, trx_method, 고른모듈]);
        if (!모듈) {
          logger.error(`[pays/ready] 등록 안 된 결제수단 거부 brand=${brand_id} trx_method=${trx_method}`);
          return response(req, res, -100, "이 쇼핑몰에서 사용할 수 없는 결제수단입니다.", false);
        }
        // 결제 키는 화면이 보낸 값을 믿지 않고 DB 에서 읽는다(2026-12-24).
        //   예전엔 몰 설정 응답(비로그인)에 pay_key·mid·tid 를 실어 보내고, 화면이 그것을 되실어 보냈다 —
        //   누구나 F12 로 키를 보고 결제사 API 를 직접 부를 수 있었다. 이제 몰 설정에서는 빼고
        //   (utils.js/payments/forspay-allowed.js 결제수단목록), 쓰는 수단만 여기서 채운다:
        //   1 수기결제(페이베리 hand 로 그대로 넘긴다), 2·21 인증결제(결제창 주소에 키가 들어가 응답으로 돌려준다).
        if ([1, 2, 21].includes(Number(trx_method))) {
          pay_key = 모듈.pay_key ?? '';
          mid = 모듈.mid ?? '';
          tid = 모듈.tid ?? '';
          req.body = { ...req.body, pay_key, mid, tid };
        }
      }
      // 비회원 주문 비밀번호 길이 검증.
      // DB 컬럼이 varchar(8) 이던 시절 프론트 maxLength 가 20 이라
      // 9자 이상이면 INSERT 가 'Data too long' 으로 터져 결제가 500 으로 끝났다.
      // 컬럼을 넓혔지만(2026-08-07_widen_transactions_password.sql) 프론트만 믿을 수 없으므로
      // 서버에서도 같은 규칙(6~16자)을 강제한다. 회원 주문은 password 가 빈 값이라 검사 대상 아님.
      if (!(user_id > 0)) {
        const pw = String(password ?? '');
        if (pw.length < 6 || pw.length > 16) {
          return response(req, res, -100, "비회원 주문 비밀번호는 6~16자로 입력해 주세요.", false)
        }
      }
      // 칸 길이(2026-11-23) — 주문명은 잘라 넣고, 이름은 50자를 넘으면 막는다(여러 곳으로 배송도 이 뒤에서 갈라진다)
      item_name = 주문명맞추기(item_name);
      if (이름너무김(buyer_name)) return response(req, res, -100, "주문하는 분 이름은 50자 이내로 입력해 주세요.", false);
      if (이름너무김(receiver)) return response(req, res, -100, "받는 분 이름은 50자 이내로 입력해 주세요.", false);
      let files = settingFiles(req.files);
      if (seller_id > 0) {
        let seller_columns = [
          `id`,
          `id`,
          `id`,
          `id`,
        ]
        let seller = await readPool.query(`SELECT ${seller_columns.join()} FROM users WHERE id=? AND level=10 AND brand_id=? AND is_delete=0`, [seller_id, brand_id]);
        seller = seller[0][0];
        if (!seller) {
          return response(req, res, -100, "셀러값이 잘못 되었습니다.", false)
        }
      }
      // ── 구매 가능 상태 하드블록(서버측) ─────────────────────────────
      // 주문 저장(persist) 전에, 주문에 포함된 상품들의 현재 status를 확인한다.
      // 구매가능 = products.status IN (0 판매중, 3 새상품). 그 외(1 중단, 2 품절, 5 비공개 등)는 차단.
      // 금액/PG 흐름은 건드리지 않고, 저장 전에 상태 가드만 추가한다.
      {
        let order_products = Array.isArray(products) ? products : [products];
        let ordered_product_ids = order_products
          .map((item) => parseInt(item?.id))
          .filter((v) => Number.isInteger(v) && v > 0);
        ordered_product_ids = [...new Set(ordered_product_ids)];
        if (ordered_product_ids.length > 0) {
          const statusPlaceholders = ordered_product_ids.map(() => '?').join(',');
          let status_rows = await readPool.query(
            `SELECT id, status FROM products WHERE id IN (${statusPlaceholders})`,
            ordered_product_ids
          );
          status_rows = status_rows[0];
          // 구매가능 상태(0 판매중, 3 새상품)가 아닌 상품이 하나라도 있으면 차단
          const is_purchasable = (s) => (s == 0 || s == 3);
          let has_blocked = status_rows.some((row) => !is_purchasable(row?.status));
          // 요청한 상품 id가 products 테이블에 없으면(삭제/부재) 역시 차단 — 조용히 통과시키지 않는다
          let existing_ids = new Set(status_rows.map((row) => parseInt(row?.id)));
          let has_missing = ordered_product_ids.some((id) => !existing_ids.has(id));
          if (has_blocked || has_missing) {
            return response(req, res, -100, "구매할 수 없는 상품이 포함되어 있습니다. (품절/판매중단)", false);
          }
        }
      }

      // ── 여러 곳으로 배송 — 결제 한 번, 배송지마다 주문(2026-11-20). 위의 주체·결제수단·상품 상태 검사는 같이 거친다.
      if (req.body?.destinations_json) {
        return await 여러곳주문(req, res, { brand_id, user_id, password, ord_num, amount, item_name, buyer_name, buyer_phone, pay_method, trx_method, seller_id, use_point, decode_dns });
      }

      // ── 결제금액 검증(서버 재계산) ────────────────────────────────────
      // 여기까지는 '살 수 있는 상품인가'만 봤다. '얼마인가'를 서버가 직접 계산해 대조한다.
      {
        const expected = await recalcOrderAmount(brand_id, products, use_point, seller_id, { zonecode, addr, country_code, country_name });
        if (!expected) {
          return response(req, res, -100, "주문 상품 정보가 올바르지 않습니다.", false);
        }
        // 「배송 안 함」 지역 — 화면이 결제 전에 막지만, 화면을 거치지 않은 요청도 여기서 막는다
        if (expected.blocked) {
          return response(req, res, -100, expected.region === 'jeju'
            ? "이 쇼핑몰은 제주 지역으로 배송하지 않습니다. 다른 주소를 선택해 주세요."
            : "이 쇼핑몰은 도서산간 지역으로 배송하지 않습니다. 다른 주소를 선택해 주세요.", false);
        }
        island = expected.island;
        shipPolicy = expected.shipPolicy ?? null;

        // 포인트는 서버에서 본다. 예전엔 프론트(OrderSheet)에서만 확인했다.
        //
        // 예전 검사는 잔액 하나뿐이었다. 그래서 가맹점이 설정해 둔 조건
        // ('일정 금액 이상 주문할 때만' / '일정 포인트 이상 모였을 때만' / '한 번에 최대 얼마')이
        // 서버에서는 전혀 지켜지지 않았다 — 화면을 거치지 않고 들어온 요청은 그냥 통과했다.
        // 판정은 화면과 같은 규칙(utils.js/point-policy.js)으로 한다.
        if (expected.usedPoint > 0) {
          if (!(user_id > 0)) {
            return response(req, res, -100, "비회원 주문은 포인트를 사용할 수 없습니다.", false);
          }
          // 잔액도 이 몰의 것만 센다 — 브랜드를 넘나들면 남의 몰 포인트로 결제된다
          // (auth.controller 의 같은 쿼리 주석 참고).
          let bal = await readPool.query(
            `SELECT SUM(point) AS point FROM points WHERE user_id=? AND brand_id=?`, [user_id, brand_id]);
          const balance = Number(bal[0][0]?.point) || 0;
          if (expected.usedPoint > balance) {
            return response(req, res, -100, "보유 포인트가 부족합니다.", false);
          }
          // 포인트를 빼기 전 주문금액으로 조건을 본다(빼고 나면 조건을 스스로 무너뜨린다).
          const 주문금액 = Number(expected.amount || 0) + Number(expected.usedPoint || 0);
          const { 상한, 사유 } = 포인트사용상한({
            dns: decode_dns, 보유: balance, 주문금액,
          });
          if (expected.usedPoint > 상한) {
            return response(req, res, -100, 사유 || "사용 가능한 포인트를 초과했습니다.", false);
          }
        }

        if (!(expected.amount >= 0)) {
          return response(req, res, -100, "결제금액이 올바르지 않습니다.", false);
        }

        const client_amount = parseInt(amount);
        if (!Number.isInteger(client_amount) || client_amount !== expected.amount) {
          // 불일치는 조작일 수도, 주문서를 띄워둔 사이 상품가가 바뀐 것일 수도 있다.
          // 어느 쪽이든 그대로 결제시키지 않는다. 원인 추적을 위해 양쪽 값을 남긴다.
          logger.error(`[pay.ready] 결제금액 불일치 brand=${brand_id} client=${amount} server=${expected.amount}`);
          return response(req, res, -100, "결제금액이 변경되었습니다. 주문서를 새로고침한 뒤 다시 시도해 주세요.", false);
        }

        // 저장과 PG 전송에는 서버 계산값을 쓴다.
        amount = expected.amount;
        products = Array.isArray(products) ? products : [products];
        for (let i = 0; i < products.length; i++) {
          products[i].order_amount = expected.lines[i]?.order_amount ?? 0;
          products[i].delivery_fee = expected.lines[i]?.delivery_fee ?? 0;
          products[i].seller_id = seller_id;
        }
      }

      // ── 셀러몰 공급가 합계(agent_amount) — 서버가 계산한다 ─────────────────────────
      // 정산의 셀러 몫 = 결제금액 × 0.9 − agent_amount (seller_adjustments·dashboard).
      // 예전엔 화면(fintree-auth.js 등)이 상품마다 product_agent_price 를 더해 보냈다.
      //   · 수량을 곱하지 않아 같은 상품 2개를 사도 공급가가 1개분만 잡혔다(셀러 몫 과다).
      //   · 값이 없는 경로에선 0 이 돼 결제금액의 90% 가 통째로 셀러 몫이 됐다.
      //   · 화면 값이라 낮춰 보내면 그만큼 셀러 몫이 부풀었다.
      // 공급가는 지금 수수료로 계산한다(utils.js/seller-price.js — 셀러상품 등록과 같은 규칙).
      // 추가상품 줄(addon_line=1)은 본사 상품가가 없으므로 넣지 않는다. 셀러가 아닌 주문은 예전 그대로 둔다.
      if (seller_id > 0) {
        const fees = await loadSellerFees(seller_id);
        const 본상품줄 = (Array.isArray(products) ? products : [products]).filter((p) => Number(p?.addon_line) !== 1);
        const ids = [...new Set(본상품줄.map((p) => parseInt(p?.id)).filter((v) => v > 0))];
        let 본사가 = new Map();
        if (ids.length > 0) {
          const [rows] = await readPool.query(
            `SELECT id, product_sale_price FROM products WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
          본사가 = new Map(rows.map((r) => [parseInt(r.id), Number(r.product_sale_price) || 0]));
        }
        agent_amount = 본상품줄.reduce((sum, p) =>
          sum + calcAgentPrice(본사가.get(parseInt(p?.id)) ?? 0, fees) * (parseInt(p?.order_count) || 0), 0);
      }

      // 배송 국가는 주문에도 남긴다 — 주소록 행은 나중에 수정·삭제될 수 있으므로
      // '그때 어디로 보내기로 했는지'는 주문 자체에 박혀 있어야 한다.
      // 컬럼이 없으면(마이그레이션 전) 건너뛴다 — 없는 컬럼을 넣으면 주문 저장이 통째로 실패한다.
      const overseasCountry = String(country_code || 'KR').toUpperCase().slice(0, 2);
      const hasCountryColumn = await hasColumn('transactions', 'country_code');
      // 주문번호 충돌 방지: 같은 ord_num 의 살아있는 주문이 이미 있으면 거절한다.
      // 프론트는 시각+난수로 만들어 정상 흐름에선 안 겹친다. 이 검사가 없으면 남의 ord_num 으로 새 주문을 만들어
      // PG 승인 통지(ord_num 기준 '최신 행' 매칭)를 가로챌 수 있다. (ord_num 인덱스가 있어 조회는 싸다)
      if (ord_num) {
        const dup = (await readPool.query(`SELECT id FROM transactions WHERE ord_num=? AND is_cancel=0 LIMIT 1`, [ord_num]))[0][0];
        if (dup) {
          return response(req, res, -100, "주문번호가 중복되었습니다. 다시 시도해 주세요.", false);
        }
      }
      let obj = {
        // 제주·도서산간 추가배송비 — 주문할 때의 판정과 금액을 남긴다(기준표가 바뀌어도 지난 주문은 그대로).
        // 칸이 없으면(마이그레이션 전) 건너뛴다 — 없는 칸을 넣으면 주문 저장이 통째로 실패한다.
        ...(await hasColumn('transactions', 'island_fee')
            ? { island_region: ['jeju', 'island'].includes(island?.region) ? island.region : null, island_fee: Number(island?.fee) || 0 }
            : {}),
        // 주문할 때의 배송비 규칙(2026-11-20) — 뒤에 가맹점이 무료배송 기준을 바꿔도 부분취소는 이 값으로 판단한다. 칸이 없으면 건너뛴다.
        ...(shipPolicy && await hasColumn('transactions', 'ship_policy') ? { ship_policy: JSON.stringify(shipPolicy) } : {}),
        brand_id,
        user_id,
        // 비회원 주문조회 비밀번호는 평문으로 저장하지 않는다.
        // 주문번호에 비밀번호가 박히던 문제와 함께 정리(주문번호 형식도 변경됨).
        // 회원 주문은 password 가 빈 값이라 그대로 '' 로 저장된다.
        password: hashOrderPassword(password),
        ord_num,
        amount,
        item_name,
        addr,
        detail_addr,
        buyer_name,
        buyer_phone,
        receiver,
        receiver_phone: addr_phone,
        zonecode,
        // 배송 요청사항. 컬럼이 없으면(마이그레이션 전) 통째로 건너뛴다 —
        // 없는 컬럼을 넣으면 주문 저장이 실패한다(국가 컬럼과 같은 방식).
        ...(await hasColumn('transactions', 'delivery_memo')
            ? { delivery_memo: delivery_memo ? String(delivery_memo).slice(0, 255) : null }
            : {}),
        ...(hasCountryColumn ? {
            country_code: overseasCountry,
            // 나라 이름은 고객이 직접 적는다 — 저장하지 않으면 주문서에서 받은 국가가 버려진다.
            country_name: country_name ? String(country_name).slice(0, 60) : null,
            city,
            state_region,
        } : {}),
        mid,
        tid,
        pay_key,
        trx_method,
        virtual_bank_code,
        virtual_acct_num,
        virtual_acct_issued_seq,
        bank_code,
        acct_num,
        use_point,
        seller_id,
        seller_amount,
        agent_amount,
        have_brother
      };
      obj = { ...obj, ...files };
      //console.log(req.body)

      if (trx_method == 4) {
        obj = { ...obj, trx_status: 5 }
      }

      if (pay_method) obj = { ...obj, pay_method }; // 포스페이 산하 결제수단(카드/카카오 등) 기록. transactions.pay_method 컬럼 필요(ALTER).

      //console.log(obj)

      // 결제로 넘어가기 전 서버가 다시 본다. 프론트 검사는 우회할 수 있다.
      //
      // 재고: 화면에 '남은 1개'가 떠 있어도 두 사람이 동시에 누르면 둘 다 통과한다.
      //       여기서 막지 않으면 없는 물건을 팔고 나서 전화로 취소를 돌려야 한다.
      // 입력항목: 행사날짜 없는 예약주문이 들어오면 업체가 고객에게 다시 물어야 한다.
      //
      // ⚠ 이 검사는 결제 **전**이라 막아도 안전하다. 결제 후에는 절대 막지 않는다
      //   (아래 차감·저장이 실패해도 주문은 그대로 만든다).
      {
        const 줄 = Array.isArray(products) ? products : [products];
        try {
          // 필수 옵션. 목록 카드의 '장바구니담기' 는 선택 정보 없이 담기므로
          // 프론트 검사가 '모르면 통과' 로 빠져나간다 — 여기가 마지막 관문이다.
          const 빠진옵션 = await findMissingRequiredOption(줄);
          if (빠진옵션) return response(req, res, -100, `${빠진옵션} 을(를) 선택해 주세요.`, false);
          // 한정판(1인당 구매수). 제한이 걸린 상품은 회원만 살 수 있다.
          const 한정 = await checkPurchaseLimit(user_id, 줄);
          if (!한정.ok) return response(req, res, -100, 한정.message, false);
          const 부족 = await checkStock(줄);
          if (!부족.ok) return response(req, res, -100, 부족.message, false);
          const 빠진항목 = await findMissingOrderFormField(줄);
          if (빠진항목) return response(req, res, -100, `${빠진항목}을(를) 입력해 주세요.`, false);
        } catch (e) {
          // 새 테이블이 아직 없으면(마이그레이션 전) 검사를 건너뛴다 — 결제를 막지 않는다.
          logger.error('주문 사전검사 실패(무시하고 진행): ' + (e?.sqlMessage || e?.message || e));
        }
      }

      obj = encForSave('transactions', obj); // PII(주문자명·전화·주소) 암호화 + blind-index(이름·전화)
      let result = await insertQuery(`${table_name}`, obj);

      //console.log(result)

      trans_id = result?.insertId;

      // 사용한 포인트를 원장에 차감으로 남긴다.
      //
      // 예전엔 transactions.use_point 컬럼에 '기록만' 하고 points 에 음수 행을 넣지 않았다.
      // 보유 포인트는 SUM(points.point) 로 계산되므로 잔액이 전혀 줄지 않았고,
      // 같은 포인트로 몇 번이든 할인받을 수 있었다(가맹점은 그만큼 매출 손실).
      // type 10 = '구매에 사용한 포인트 감소건'.
      if (use_point > 0 && user_id > 0 && trans_id > 0) {
        await insertQuery(`points`, {
          brand_id,
          user_id,
          sender_id: 0,
          point: -Math.abs(parseInt(use_point) || 0),
          type: 10,
          trans_id,
        });
      }

      let insert_item_data = [];

      products = Array.isArray(products) ? products : [products];

      let product_seller_ids = products.map((item) => {
        return item?.seller_id ?? 0;
      });
      product_seller_ids.unshift(0);
      const sellerPlaceholders = product_seller_ids.map(() => '?').join(',');
      let seller_data = await readPool.query(
        `SELECT * FROM users WHERE brand_id=? AND id IN (${sellerPlaceholders})`,
        [brand_id ?? 0, ...product_seller_ids]
      );
      seller_data = seller_data[0];

      /*let trx_fee = await readPool.query(
        `SELECT seller_trx_fee FROM brands WHERE id=${brand_id ?? 0}`
      )
      let amount_ = amount * (1 + trx_fee[0][0].seller_trx_fee / 100)
      console.log(amount_)

      trx_fee = trx_fee[0][0].seller_trx_fee

      for (var i = 0; i < products.length; i++) {
        let val = parseInt(products[i]?.order_amount * (1 + trx_fee / 100))
        products[i].order_amount = val;
      }*/

      for (var i = 0; i < products.length; i++) {
        const matchedSeller = _.find(seller_data, { id: parseInt(products[i]?.seller_id) });
        insert_item_data.push([
          trans_id,
          parseInt(products[i]?.id),
          products[i]?.order_name,
          parseInt(products[i]?.order_amount),
          parseInt(products[i]?.order_count),
          옵션칸맞추기(products[i]?.groups),
          (isNaN(products[i]?.delivery_fee) ? 0 : products[i]?.delivery_fee),
          parseInt(products[i]?.seller_id ?? 0),
          parseFloat(matchedSeller?.seller_trx_fee ?? 0),
          parseInt(matchedSeller?.seller_trx_fee_type ?? 0),
        ]);
      }
      //console.log(req.body)

      if (insert_item_data.length > 0) {
        let insert_item_result = await writePool.query(
          `INSERT INTO transaction_orders (trans_id, product_id, order_name, order_amount, order_count, order_groups, delivery_fee, seller_id, seller_trx_fee, seller_trx_fee_type) VALUES ?`,
          [insert_item_data]
        );
      }
      // 주문 추가 입력항목(행사일·행사장소 등). 상품상세에서 받아 장바구니 줄에 실려 온다.
      // 줄 순서를 transaction_orders 와 맞추기 위해 같은 products 배열을 그대로 넘긴다.
      //
      // 실패해도 결제를 막지 않는다 — 여기서 던지면 카드는 승인됐는데 주문이 안 만들어지는
      // 상황이 된다. 값이 빠진 주문은 업체가 고객에게 물어보면 되지만, 결제 실패는 되돌리기 어렵다.
      try {
        await saveOrderFormValues(trans_id, products);
      } catch (e) {
        logger.error('order_form save failed: ' + (e?.message ?? e));
      }
      // 재고 차감. 원장(product_stock_moves)의 UNIQUE 가 중복 차감을 막으므로
      // 결제 콜백이 두 번 들어와도 재고는 한 번만 줄어든다.
      let stockOk = true;
      try {
        stockOk = await decreaseStock(trans_id, products);
      } catch (e) {
        logger.error('재고 차감 실패(주문은 그대로 진행): ' + (e?.sqlMessage || e?.message || e));
      }
      if (stockOk === false) {
        // 마지막 재고를 다른 주문이 먼저 가져간 경우(초과 판매). 아직 결제(PG) 전이라 여기서 멈추면 돈은 안 움직인다.
        // 예전엔 로그만 남기고 주문·결제를 그대로 진행해 재고가 음수/초과판매가 됐다.
        await 결제실패정리(trans_id);
        return response(req, res, -100, "재고가 부족하여 주문할 수 없습니다. 수량을 확인해 주세요.", false);
      }
      if (trx_method == 1) {
        let result = await axios.post(
          `${process.env.NOTI_URL}/api/v2/pay/hand`,
          { ...req.body, temp: trans_id }
        );
        if (result?.data?.result_cd != "0000") {
          return 결제실패응답(trans_id, req, res, -100, result?.data?.result_msg, false);
        }
      }

      if (trx_method == 3) {
        const formData = qs.stringify({ ...req.body });

        let result = await axios.post(
          `https://api.fintree.kr/payment.keyin`, formData, {
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded'
          }
        }
        );
        //console.log(result)
        if (result?.data?.resultCd == "9999") {
          return 결제실패응답(trans_id, req, res, -100, result?.data?.resultMsg, false);
        } else {
          return;
        }
      }

      if (trx_method == 4) {
        const { tid, ediDate, mid, goodsAmt, charSet, encData, signData } = req.body
        const formData = qs.stringify({ tid, ediDate, mid, goodsAmt, charSet, encData, signData });
        //console.log(formData)
        let result = await axios.post(
          `https://api.fintree.kr/payment.do`, formData, {
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded'
          }
        }
        );
        //console.log(result)
        if (!["0000", "3001"].includes(result?.data?.resultCd)) {
          // 이 경로는 저장할 때 결제완료(5)로 넣는다 — 실패면 결제실패(-1)로 되돌려야 결제완료로 남지 않는다.
          await writePool.query(`UPDATE transactions SET trx_status=-1 WHERE id=? AND trx_status=5`, [trans_id]);
          return 결제실패응답(trans_id, req, res, -100, result?.data?.resultMsg, false);
        } else {
          새주문알림예약(trans_id); // 이 결제수단은 저장할 때 이미 결제완료(5)다
          return response(req, res, 100, "success", {
            id: trans_id,
          });
        }
      }

      if (trx_method == 5) {
        let result = await axios.post(
          `https://api.weroutefincorp.com/api/v2/pay/hand`,
          { ...req.body, },
          {
            headers: {
              'Accept': 'application/json',
              'Content-Type': 'application/json',
              'Authorization': pay_key,
              'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/122.0.0.0 Safari/537.36',
            }
          }
        );
        if (result?.data?.result_cd != "0000") {
          return 결제실패응답(trans_id, req, res, -100, result?.data?.result_msg, false);
        }
      }

      // ─────────────────────────────
      // 페이레터(PayLetter) 결제요청
      //  - 거래 생성 후 결제요청 API 호출 → 결제창 URL(online/mobile) 반환
      //  - 확정은 return/callback 핸들러에서 상태조회로 재검증 후 처리
      // ─────────────────────────────
      if (trx_method == 40) {
        try {
          // 인증정보는 payment_modules 테이블에서 조회 (MID=client_id, 결제키=API키)
          const creds = await getPayletterCreds(brand_id);
          if (!creds?.client_id || !creds?.payment_key) {
            logger.error(`[payletter] 결제모듈 설정 누락 — brand_id=${brand_id} (관리자 결제모듈에 MID=client_id, 결제키=API키 입력 필요)`);
            return 결제실패응답(trans_id, req, res, -100, 결제시작실패문구, false);
          }
          // return/callback 주소는 요청에서 유도 (별도 env 불필요)
          const front_url = (req.body.front_url || "").toString().trim();
          const backBase = `${req.protocol}://${req.get('host')}`;
          const order_no = String(ord_num || `PL${trans_id}`).replace(/[^a-zA-Z0-9]/g, '').slice(0, 50);
          const return_url = `${backBase}/api/pays/payletter/return?front=${encodeURIComponent(front_url)}`;
          const callback_url = `${backBase}/api/pays/payletter/callback`;

          const pl = await requestPayment({
            client_id: creds.client_id,
            payment_key: creds.payment_key,
            pgcode: 'creditcard',
            user_id: String(user_id || buyer_phone || trans_id),
            user_name: buyer_name,
            order_no,
            amount,
            product_name: item_name || '상품',
            return_url,
            callback_url,
            custom_parameter: String(trans_id),
          });

          if (!pl?.online_url && !pl?.mobile_url) {
            // 이 자리에는 원래 로그가 없었다. 사유가 손님 화면으로만 갔고 어디에도 안 남아서,
            // '결제가 안 된다'는 문의를 받아도 무엇 때문인지 확인할 방법이 없었다.
            // ⚠ 응답 본문에 협력사 내부 오류가 실려 오므로 로그에만 남긴다(포스페이와 같은 이유).
            logger.error(`[payletter] 결제요청 URL 없음 — trans_id=${trans_id} resp=${JSON.stringify(pl)}`);
            return 결제실패응답(trans_id, req, res, -100, 결제시작실패문구, false);
          }

          // 상태조회 검증 시 사용할 order_no를 거래에 동기화(원본 ord_num을 정규화한 값)
          await updateQuery(table_name, { ord_num: order_no }, trans_id);

          return response(req, res, 100, "success", {
            id: trans_id,
            token: pl?.token,
            online_url: pl?.online_url,
            mobile_url: pl?.mobile_url,
          });
        } catch (e) {
          logger.error(errText(e));
          return 결제실패응답(trans_id, req, res, -100, 결제시작실패문구, false);
        }
      }

      // ─────────────────────────────
      // 포스페이(Forspay External API, direct_pg_ui) 인증결제
      //  - 체크아웃 세션 생성 → PG 결제창 URL(launch_page_url) 반환
      //  - 확정은 return/callback 에서 거래조회(GET /transactions)로 재검증
      // ─────────────────────────────
      if (trx_method == 41) {
        // 실패했을 때 '무엇을 보냈는지' 를 남기려면 catch 에서도 값이 보여야 한다.
        // try 안의 const 는 catch 에서 안 보인다(블록 스코프) — 여기 담아 두고 catch 는 이것만 읽는다.
        const 진단 = { ord_num: '(미정)', method: '(미정)', pg_method_id: '-', route: '-', provider: '(자동)', app_key_len: 0 };
        // 결제창 열기가 실패하면 포스페이에 다시 물어, 고른 대분류가 빠졌으면 주문서에서 바로 숨긴다(기다리지 않는다).
        let 대분류다시확인 = () => {};
        try {
          const creds = await getForspayCreds(brand_id);
          진단.app_key_len = String(creds?.app_key ?? '').length;
          if (!creds?.app_key) {
            logger.error(`[forspay] 결제모듈 설정 누락 — brand_id=${brand_id} (결제모듈 '결제키'에 App key 입력 필요)`);
            return 결제실패응답(trans_id, req, res, -100, 결제시작실패문구, false);
          }
          if (!FORSPAY_API_BASE || FORSPAY_API_BASE.includes('REPLACE')) {
            logger.error(`[forspay] Base URL 미설정 — brand_id=${brand_id} (서버 .env 의 FORSPAY_API_BASE 필요)`);
            return 결제실패응답(trans_id, req, res, -100, 결제시작실패문구, false);
          }
          // 구매자가 고른 결제수단 → 포스페이 파라미터 매핑 (미지정 시 신용카드)
          const fsMethod = getForspayMethod(pay_method) || getForspayMethod('card');
          진단.method = fsMethod?.key ?? '(없음)';
          진단.pg_method_id = fsMethod?.pg_method_id ?? '-';
          진단.route = fsMethod?.route ?? '-';
          if (fsMethod?.pending) {
            logger.error(`[forspay] 준비 중인 결제수단 요청 — brand_id=${brand_id} method=${fsMethod.label}`);
            return 결제실패응답(trans_id, req, res, -100, '아직 준비 중인 결제수단입니다. 다른 방법으로 결제해 주세요.', false);
          }
          // 링크결제 — 결제창을 열지 않고 결제 주소를 준다(utils.js/payments/forspay-link.js)
          if (fsMethod?.key === 'link') {
            const pay_ord = String(ord_num || `FS${trans_id}`).replace(/[^a-zA-Z0-9]/g, '').slice(0, 64);
            진단.ord_num = pay_ord;
            await updateQuery(table_name, { ord_num: pay_ord }, trans_id);   // 링크 기록과 같은 번호로 맞춘 뒤에 링크를 만든다
            const 링크 = await 링크결제시작({ req, creds, brand_id, trans_ids: [trans_id], pay_ord, amount, item_name, buyer_name });
            if (!링크.ok) return 결제실패응답(trans_id, req, res, -100, 링크.message, false);
            return response(req, res, 100, "success", { id: trans_id, ...링크.data });
          }
          // PG(페이레터/나이스) 라우팅: 수단별 지정 → 모듈 기본(MID) → 미지정 시 포스페이 자동
          const routedProvider = creds?.method_provider?.[fsMethod.key];
          const fsProvider = (routedProvider !== undefined && routedProvider !== null && String(routedProvider).trim() !== '')
            ? routedProvider
            : creds.pg_provider_id;
          진단.provider = fsProvider ?? '(자동)';
          대분류다시확인 = () => { 실패후대분류다시확인(brand_id, creds.app_key, fsMethod).catch(() => {}); };
          const front_url = (req.body.front_url || "").toString().trim();
          const backBase = `${req.protocol}://${req.get('host')}`;
          const order_no = String(ord_num || `FS${trans_id}`).replace(/[^a-zA-Z0-9]/g, '').slice(0, 64);
          진단.ord_num = order_no;
          const return_url = `${backBase}/api/pays/forspay/return?front=${encodeURIComponent(front_url)}&trans=${trans_id}&ord=${encodeURIComponent(order_no)}`;

          // 결제창 방식: 'forspay_ui'(포스페이 자체 결제 팝업 + FORSPAY_READY/RESULT 메시징) 또는
          // 'direct_pg_ui'(PG 호스팅 페이지 URL). 결제 핵심이라 env 플래그로 켜고 끈다 —
          // 기본은 direct_pg_ui 라 배포만으로 동작이 바뀌지 않는다. 테스트 후 FORSPAY_CHECKOUT_MODE=forspay_ui 로 활성화.
          // 두 방식 모두 결제완료 확정은 손님이 돌아올 때 서버가 거래조회로 한다(forspayReturn·forspayConfirm → 포스페이결과판정).
          // noti_url 웹훅(forspayCallback)과 3시간마다 도는 대조는 복귀를 놓친 결제·포스페이 직권취소를 잡는 보조다
          // (2026-11-23 포스페이 답: 노티는 통신 오류·직권취소 대비 보조, 거래 처리는 자체 DB로).
          const requested_mode = (process.env.FORSPAY_CHECKOUT_MODE === 'forspay_ui') ? 'forspay_ui' : 'direct_pg_ui';

          const session = await forspayCreateSession({
            app_key: creds.app_key,
            amount,
            item_name: item_name || '상품',
            buyer_name,
            ord_num: order_no,
            pg_method_id: fsMethod.pg_method_id,
            route: fsMethod.route,
            foreign_method: fsMethod.foreign_method,
            pg_provider_id: fsProvider,    // 비어있으면 포스페이 자동 라우팅
            return_url,
            user_agent: req.body.user_agent || 'WP',
            buyer_phone,
            buyer_email: req.body.buyer_email,
            billaddrcity: req.body.billaddrcity,
            checkout_mode: requested_mode,
          });

          // return/webhook 매칭용 ord_num을 거래에 동기화(정규화 값). (두 방식 공통)
          await updateQuery(table_name, { ord_num: order_no }, trans_id);

          // ⚠ 포스페이가 '실제로 준' 방식으로 분기한다(요청 모드가 아니라).
          //   forspay_ui 를 요청해도 계정/수단이 미지원이면 포스페이가 direct_pg_ui(launch_page_url)로 강등해 준다
          //   (2026-09-01 실측: card/pg_method_id=0 은 forspay_ui 요청해도 direct_pg_ui 로 내려옴).
          //   그래서 embed.popup_url 이 오면 forspay_ui, 아니면 launch_page_url(direct_pg_ui)로 응답한다.
          if (session?.embed?.popup_url) {
            // 포스페이 자체 결제 팝업. 프론트가 embed.popup_url 을 window.open,
            // 팝업 FORSPAY_READY 수신 뒤 embed.init_payload 를 postMessage(문서 규격).
            return response(req, res, 100, "success", {
              id: trans_id,
              checkout_mode: 'forspay_ui',
              order_code: session?.order_code,
              popup_url: session.embed.popup_url,
              init_payload: session.embed.init_payload,
            });
          }

          // direct_pg_ui: PG 결제창 URL
          let launch_page_url = session?.launch_page_url;
          if (!launch_page_url && session?.order_code) {
            // create가 launch_page_url을 안 준 경우 /pay 로 조회
            const launched = await forspayGetLaunch({ app_key: creds.app_key, order_code: session.order_code, return_url, user_agent: req.body.user_agent || 'WP' });
            launch_page_url = launched?.launch_page_url;
          }
          if (!launch_page_url) {
            // 포스페이가 2xx 로 오류바디(예: {"error":"No payment module configured..."})를 줄 수 있다.
            // HTTP 상태만 보면 성공이라 여기서 걸러야 한다. 사유는 **로그에만** 남긴다 —
            // 손님에게는 결제시작실패문구 를 보낸다(그 이유는 정의부 주석 참고).
            logger.error(`[forspay] launch_page_url 없음 — resp=${JSON.stringify(session)}`);
            대분류다시확인();
            // 포스페이 거절 코드(PV…)가 있으면 손님이 할 일을 알려 준다(한도 초과 → 금액 줄이기, 꺼진 수단 → 다른 수단).
            return 결제실패응답(trans_id, req, res, -100, 거절안내(거절코드(session)) ?? 결제시작실패문구, false);
          }

          return response(req, res, 100, "success", {
            id: trans_id,
            checkout_mode: 'direct_pg_ui',
            order_code: session?.order_code,
            launch_page_url,
          });
        } catch (e) {
          // 포스페이가 990 '시스템 에러입니다' 만 돌려주는 일이 있다(2026-08-21 mbc01).
          // 그 한 줄만 남기면 우리가 무엇을 보냈는지 알 수 없어 PG 에 문의할 근거가 없다.
          // 보낸 값을 함께 남긴다 — App key 는 절대 남기지 않는다(길이만).
          logger.error('[forspay] 세션 생성 실패'
            + ` brand_id=${brand_id} trans_id=${trans_id} ord_num=${진단.ord_num}`
            + ` amount=${amount} method=${진단.method} pg_method_id=${진단.pg_method_id}`
            + ` route=${진단.route} pg_provider_id=${진단.provider}`
            + ` app_key_len=${진단.app_key_len}`
            + ` ${errText(e)}`);
          대분류다시확인();
          return 결제실패응답(trans_id, req, res, -100, 거절안내(거절코드(e?.response?.data)) ?? 결제시작실패문구, false);
        }
      }

      return response(req, res, 100, "success", {
        id: trans_id,
        // 인증결제(페이베리 2·위루트 21)는 화면이 결제창 주소에 키를 넣어 연다 — 이 주문을 시작한 사람에게만 돌려준다.
        ...([2, 21].includes(Number(trx_method)) ? { pay_key, mid, tid } : {}),
      });
    } catch (err) {
      console.log(err);
      logger.error(errText(err));
      // 예외로 빠져나갈 때도 잡아둔 재고를 놓아준다.
      // 거래가 안 만들어졌으면 trans_id 가 없고, 그때는 원장에도 아무것도 없어 무해하다.
      try { if (trans_id) await 결제실패정리(trans_id); } catch (e) { /* 이미 로그를 남긴다 */ }
      return response(
        req,
        res,
        -200,
        err?.response?.data?.result_msg || "서버 에러 발생",
        false
      );
    } finally {
    }
  },
  result: async (req, res, next) => {
    //결제완료
    try {
      // 예전 PG(페이베리 수기 등)가 서버끼리 부르던 결제완료·취소 통지다. 허용 IP 에서 온 것만 받는다.
      // 2026-11-30 이후 이 경로를 부른 건 전부 외부 공격 도구였다 — 자기가 만든 결제모듈의 mid 를 넣어
      // 시험 몰 주문(11570039)을 결제 없이 「결제완료」로 바꿨다. 최근 120일 정상 결제는 전부 포스페이(41)라 이 경로를 쓰지 않는다.
      // 예전 PG 를 다시 붙이면 그 PG 의 통지 서버 IP 를 .env PAY_RESULT_ALLOW_IPS(쉼표 구분)에 넣는다. 비워 두면 전부 거절.
      if (!결과통지허용IP(req)) {
        logger.error(`[pays/result] 허용되지 않은 IP — 거부 (ip=${요청IP(req)})`);
        return response(req, res, -100, "잘못된 접근입니다.", false);
      }

      const decode_user = checkLevel(req.cookies.token, 0, res);
      const decode_dns = checkDns(req.cookies.dns);

      let {
        mid,
        tid,
        trx_id,
        amount,
        ord_num,
        appr_num,
        item_name,
        buyer_name,
        buyer_phone,
        acquirer,
        issuer,
        card_num,
        installment,
        trx_dttm,
        is_cancel = 0,
        temp,
        ori_trx_id,
      } = req.body;
      const id = temp;
      let obj = {};
      let pay_data = {};
      if (is_cancel) {
        pay_data = await readPool.query(
          `SELECT * FROM ${table_name} WHERE trx_id=? AND is_cancel=0`,
          [ori_trx_id]
        );
        pay_data = pay_data[0][0];
      } else {
        pay_data = await readPool.query(`SELECT * FROM ${table_name} WHERE id=?`, [
          id,
        ]);
        pay_data = pay_data[0][0];
      }
      if (!pay_data) {
        return response(req, res, -100, "거래를 찾을 수 없습니다.", false);
      }
      // ── 콜백 검증 ──────────────────────────────────────────────────────────────
      // 이 엔드포인트는 PG(페이베리/수기) 서버가 서버-서버로 부르는 결제완료·취소 통지라 인증 쿠키가 없다.
      // 예전엔 temp(거래 id)만 알면 누구나 '결제완료'로 바꾸고 body 의 amount 로 포인트까지 적립시킬 수 있었다.
      //  ① mid 가 그 브랜드·결제수단 결제모듈의 mid 와 일치해야 한다(PG 가 아니면 모르는 값).
      //  ② 승인 통지는 결제대기(trx_status=0) 인 PG 결제건에만 — 무통장(10/11)은 사람이 확정한다.
      //  ③ 금액은 body 가 아니라 DB 의 주문금액을 쓴다.
      // (최근 60일 거래가 전부 포스페이(41)라 이 경로는 사실상 레거시다 — 정상 통지가 막히면 로그로 드러난다)
      // 포스페이(41)는 이 경로로 확정하지 않는다 — 전용 경로(return·callback·confirm)가 거래조회로 확인한다.
      // 포스페이 모듈의 mid 자리에는 PG 번호(1·4 같은 작은 수)가 들어가 맞히기 쉬웠다(2026-10-19 점검).
      if (Number(pay_data?.trx_method) === 41) {
        logger.error(`[pays/result] 포스페이 주문은 이 경로로 처리하지 않음 — 거부 (trans=${pay_data?.id})`);
        return response(req, res, -100, "잘못된 접근입니다.", false);
      }
      const pgModule = (await readPool.query(
        `SELECT mid FROM payment_modules WHERE brand_id=? AND trx_type=? ORDER BY id DESC LIMIT 1`,
        [pay_data?.brand_id, pay_data?.trx_method]))[0][0];
      if (!pgModule?.mid || String(mid ?? '') !== String(pgModule.mid)) {
        logger.error(`[pays/result] mid 불일치 — 거부 (trans=${pay_data?.id}, brand=${pay_data?.brand_id}, method=${pay_data?.trx_method})`);
        return response(req, res, -100, "잘못된 접근입니다.", false);
      }
      if (!is_cancel) {
        if (Number(pay_data?.trx_status) !== 0 || [10, 11].includes(Number(pay_data?.trx_method))) {
          return response(req, res, -100, "처리할 수 없는 거래 상태입니다.", false);
        }
        amount = pay_data?.amount; // 적립·기록 모두 DB 금액 기준
      } else if (Number(pay_data?.is_cancel_trans) === 1) {
        return response(req, res, 100, "success", {}); // 이미 취소 반영됨(멱등)
      }
      let dns_data = await readPool.query("SELECT * FROM brands WHERE id=?", [
        pay_data?.brand_id,
      ]);
      dns_data = dns_data[0][0];
      dns_data["setting_obj"] = JSON.parse(dns_data?.setting_obj ?? "{}");
      if (is_cancel) {
        obj = {
          ...pay_data,
          ori_trx_id,
          cxl_dt: trx_dttm.split(" ")[0],
          cxl_tm: trx_dttm.split(" ")[1],
          is_cancel: 1,
          amount: amount * -1,
          transaction_id: pay_data?.id,
        };
        delete obj.is_delete;
        delete obj.created_at;
        delete obj.updated_at;
        delete obj.id;
        let result = await insertQuery(`${table_name}`, obj);
        // await 가 빠져 있었다 — 여기서 DB 오류가 나면 잡히지 않는 rejection 으로 프로세스가 죽는다.
        let update_pay_data = await updateQuery(table_name, {//이미 결제된건 취소로 판별
          is_cancel_trans: 1,
        }, pay_data?.id);
        // 재고 복구 · 적립 포인트 회수 · 사용 포인트 환불.
        //
        // 예전엔 이 자리에 포인트 처리가 손으로 두 덩어리 적혀 있었다(적립 회수 + 사용 복원).
        // 다른 PG 경로에는 그게 없어서, **같은 취소인데 결제사에 따라 포인트가 달리 움직였다**.
        // 이제 전부 applyCancelEffects 하나를 쓴다 — 여기 남겨두면 이중으로 들어간다.
        //
        // 회수 금액도 요율(point_rate)로 다시 계산하지 않고 **원장에 실제로 적립된 만큼**을 되돌린다.
        // 요율은 나중에 바뀔 수 있어서, 다시 계산하면 적립된 적 없는 금액을 회수하게 된다.
        await applyCancelEffects(pay_data?.id);
      } else {
        obj = {
          trx_id,
          appr_num,
          acquirer,
          issuer,
          card_num,
          trx_dt: trx_dttm.split(" ")[0],
          trx_tm: trx_dttm.split(" ")[1],
          trx_status: 5,
        };
        // 원자적 확정: 결제대기(<>5) 인 행만 5 로 바꾸고, 실제로 바뀐 경우에만 적립한다(통지 중복·경합 시 이중 적립 방지).
        const [markRes] = await writePool.query(
          `UPDATE ${table_name} SET trx_id=?, appr_num=?, acquirer=?, issuer=?, card_num=?, trx_dt=?, trx_tm=?, trx_status=5
            WHERE id=? AND trx_status<>5`,
          [obj.trx_id ?? null, obj.appr_num ?? null, obj.acquirer ?? null, obj.issuer ?? null, obj.card_num ?? null, obj.trx_dt, obj.trx_tm, id]
        );
        if (!markRes?.affectedRows) {
          return response(req, res, 100, "success", {}); // 이미 확정됨(멱등)
        }
        await logTrx({ trans_id: id, brand_id: dns_data?.id, kind: 'approve', from_status: Number(pay_data?.trx_status), to_status: 5, actor: { type: 'system' }, note: 'PG 승인 확정' });
        await 늦은승인정리(pay_data, { note: 'PG 통지' });
        새주문알림예약(id); // 가맹점 새 주문 알림톡(켜진 몰만, 응답은 안 기다림)
        // 적립은 정책 함수 한 곳에서 센다 — 여기서 직접 곱하면 적립률 상한(100%)이 안 걸린다.
        const 쌓을것 = 적립예정({ dns: dns_data, 결제금액: amount });
        if (쌓을것 > 0) {
          let result2 = await insertQuery(`points`, {
            brand_id: dns_data?.id,
            user_id: pay_data?.user_id,
            sender_id: 0,
            point: 쌓을것,
            type: 0,
            trans_id: id,
          });
        }
      }

      return response(req, res, 100, "success", {});
    } catch (err) {
      console.log(err);
      logger.error(errText(err));
      return response(req, res, -200, 서버오류문구(err), false);
    } finally {
    }
  },
  cancel: async (req, res, next) => {
    //결제취소
    try {

      const decode_user = checkLevel(req.cookies.token, 0, res);
      const decode_dns = checkDns(req.cookies.dns);
      // 인가가 전혀 없어 주문 id 만 알면 로그인 없이 남의 결제를 취소할 수 있었다.
      // 결제 취소는 운영자 이상만, 자기 브랜드 주문에 대해서만 가능하다.
      if (!decode_user || decode_user?.level < 10) {
        return lowLevelException(req, res);
      }
      const { trx_id, pay_key, amount, mid, tid, canAmt, canMsg, partCanFlg, encData, ediDate, id } = req.body;
      // ⚠ id 는 필수다.
      //   예전 형태는 `if (id) { ...소유 확인... }` 이라, id 만 빼고 호출하면 소유 검증이
      //   통째로 건너뛰어졌다. 그런데 아래 기본 취소 흐름(fintree/weroute/payvery)은 id 없이도
      //   body 의 trx_id·tid·pay_key 만으로 PG 에 취소를 걸어버리므로, 검증만 사라지고 취소는 그대로
      //   나갔다 — 다른 브랜드 거래도 취소할 수 있었다.
      //   id 가 없으면 애초에 취소 대상을 특정할 수 없으니 여기서 끊고, 검증은 무조건 통과시킨다.
      //   (프론트 호출부 pages/manager/orders/trx/[type].js·trx-cancel/[type].js 는 항상 id 를 보낸다)
      if (!(parseInt(id) > 0)) {
        return response(req, res, -100, "취소할 주문을 특정할 수 없습니다.", false);
      }
      const trx_rows = await readPool.query(`SELECT id, brand_id, trx_method FROM transactions WHERE id=? LIMIT 1`, [id]);
      const trx_row = trx_rows[0][0];
      if (!trx_row || !canWriteBrand(decode_user, trx_row?.brand_id)) {
        return lowLevelException(req, res);
      }
      let { pg } = req.body;
      // 프론트가 pg를 안 실어보내도, 거래의 trx_method로 결제사를 판별해 안전하게 라우팅
      // (40=페이레터, 41=포스페이. 그 외는 기존 기본 취소 흐름 유지)
      if (!pg) {
        if (trx_row?.trx_method == 40) pg = 'payletter';
        else if (trx_row?.trx_method == 41) pg = 'forspay';
      }
      let files = settingFiles(req.files);
      let obj = {};
      const formData = qs.stringify({ trx_id, pay_key, amount, mid, tid, canAmt, canMsg, partCanFlg, encData, ediDate });

      // 포스페이 취소: 거래의 ord_num으로 취소 API 호출
      if (pg === 'forspay') {
        let trx = await readPool.query(`SELECT * FROM transactions WHERE id=?`, [id]);
        trx = trx[0][0];
        if (!trx) {
          return response(req, res, -100, "거래를 찾을 수 없습니다.", false);
        }
        const creds = await getForspayCreds(trx.brand_id);
        if (!creds?.app_key) {
          return response(req, res, -100, "포스페이 결제모듈 설정이 없습니다.", false);
        }
        // ⚠ 금액은 화면이 보낸 값을 쓰지 않는다 — 결제금액(transactions.amount = Σ줄 − 사용 포인트)이 곧 PG 에 남은 현금이다.
        //   사용 포인트는 markCanceled → applyCancelEffects 가 포인트로 돌려준다.
        //   부분취소 이력이 있으면 남은 현금을 여기서 알 수 없으니 부분취소 창(남은 수량 전부 = 전체취소)으로 보낸다.
        //   (2026-10-19 오픈 전 점검)
        if (Number(trx.is_cancel_trans) === 1 || Number(trx.is_cancel) === 1) {
          return response(req, res, -100, "이미 취소된 주문입니다.", false);
        }
        if (결제확인전(trx) && Number(decode_user?.level) < 50) {
          return response(req, res, -100, 결제확인전문구, false);
        }
        const [[부분]] = await readPool.query(`SELECT COUNT(*) AS n FROM transaction_cancels WHERE trans_id=?`, [trx.id]);
        if (Number(부분?.n) > 0) {
          return response(req, res, -100, "부분취소한 주문입니다. 「부분취소」 창에서 남은 수량을 모두 선택해 취소해 주세요.", false);
        }
        const 현금 = Math.max(0, Number(trx.amount) || 0);
        // 콘솔에서 이미 일부를 취소했다면 전액 취소를 걸면 안 된다(남은 것보다 많이 건다). 우리 기록은 0원.
        const 대조 = await 포스페이취소대조(trx, 0);
        if (대조?.ok === false) return response(req, res, -100, 대조.message, false);
        const 결과 = await withCancelLock(trx.id, async () => {
          // 잠금 안에서 다시 읽는다 — 다른 요청이 방금 취소했을 수 있다
          const [[지금]] = await readPool.query(`SELECT is_cancel_trans, is_cancel FROM transactions WHERE id=?`, [trx.id]);
          if (Number(지금?.is_cancel_trans) === 1 || Number(지금?.is_cancel) === 1) return { ok: false, message: "이미 취소된 주문입니다." };
          try {
            // 묶음 주문이면 포스페이에는 묶음 번호로 이 주문 금액만큼 부분취소한다(여러 곳으로 배송, 2026-11-20)
            if (현금 > 0) await forspayCancelTransaction({ app_key: creds.app_key, ord_num: 결제주문번호(trx), amount: 현금 });
          } catch (e) {
            logger.error(errText(e));
            return { ok: false, code: -200, message: e?.response?.data?.message || "포스페이 취소 실패" };
          }
          await markCanceled(id, { actor: actorOf(decode_user, 'admin') });
          return { ok: true };
        });
        if (!결과) return response(req, res, -100, "같은 주문의 취소가 처리 중입니다. 잠시 후 다시 확인해 주세요.", false);
        if (!결과.ok) return response(req, res, 결과.code ?? -100, 결과.message, false);
        return response(req, res, 100, "success", {});
      }

      // 페이레터 취소: 거래에서 user_id/tid(trx_id)를 읽어 취소 API 호출
      if (pg === 'payletter') {
        let trx = await readPool.query(`SELECT * FROM transactions WHERE id=?`, [id]);
        trx = trx[0][0];
        if (!trx) {
          return response(req, res, -100, "거래를 찾을 수 없습니다.", false);
        }
        const creds = await getPayletterCreds(trx.brand_id);
        if (!creds?.client_id || !creds?.payment_key) {
          return response(req, res, -100, "페이레터 결제모듈 설정이 없습니다.", false);
        }
        const ip_addr = (req.headers['x-forwarded-for'] || req.socket?.remoteAddress || req.ip || '127.0.0.1').toString().split(',')[0].trim();
        const cancelRes = await cancelPayment({ client_id: creds.client_id, payment_key: creds.payment_key, user_id: trx.user_id, tid: trx.trx_id, ip_addr, pgcode: 'creditcard' });
        if (cancelRes?.tid) {
          await markCanceled(id, { actor: actorOf(decode_user, 'admin') });
          return response(req, res, 100, "success", {});
        }
        return response(req, res, -200, cancelRes?.message || "페이레터 취소 실패", false);
      }

      if (decode_dns.id == 74) {
        let fintree_cancel = await axios.post(
          `https://api.fintree.kr/payment.cancel`, formData,
          {
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded'
            }
          }
        );
        //console.log(fintree_cancel)
        fintree_cancel = fintree_cancel?.data ?? {};
        if (fintree_cancel?.resultCd == "0000") {
          await markCanceled(id, { column: 'is_cancel', actor: actorOf(decode_user, 'admin') });
          return response(req, res, 100, "success", {});
        } else {
          return response(req, res, -200, fintree_cancel?.result_msg, false);
        }
      } else if (decode_dns.id == 95) {
        let pay_cancel = await axios.post(
          `https://api.weroutefincorp.com/api/v2/pay/cancel`,
          {
            trx_id,
            pay_key,
            amount,
            mid,
            tid,
          },
          {
            headers: {
              'Accept': 'application/json',
              'Content-Type': 'application/json',
              'Authorization': pay_key,
              'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/122.0.0.0 Safari/537.36',
            }
          }
        );
        pay_cancel = pay_cancel?.data ?? {};
        if (pay_cancel?.result_cd == "0000") {
          await markCanceled(id, { actor: actorOf(decode_user, 'admin') });
          return response(req, res, 100, "success", {});
        } else {
          return response(req, res, -200, pay_cancel?.result_msg, false);
        }
      } else {
        let payvery_cancel = await axios.post(
          `${process.env.NOTI_URL}/api/v2/pay/cancel`,
          {
            trx_id,
            pay_key,
            amount,
            mid,
            tid,
          }
        );
        payvery_cancel = payvery_cancel?.data ?? {};
        if (payvery_cancel?.result_cd == "0000") {
          // 예전엔 PG 에만 취소를 걸고 DB 를 전혀 안 바꿨다 —
          // 화면에는 정상 주문으로 남고 매출 집계도 취소분을 그대로 안고 갔다.
          await markCanceled(id, { actor: actorOf(decode_user, 'admin') });
          return response(req, res, 100, "success", {});
        } else {
          return response(req, res, -200, payvery_cancel?.result_msg, false);
        }
      }
    } catch (err) {
      console.log(err);
      logger.error(errText(err));
      return response(
        req,
        res,
        -200,
        err?.response?.data?.result_msg || "서버 에러 발생",
        false
      );
    } finally {
    }
  },
  // 부분취소 — 남은 수량 조회.
  // 관리자 화면이 '이 줄은 몇 개까지 취소 가능한지' 를 그리는 데 쓴다.
  cancelState: async (req, res, next) => {
    try {
      const decode_user = checkLevel(req.cookies.token, 0, res);
      if (!decode_user || decode_user?.level < 10) return lowLevelException(req, res);
      const id = parseInt(req.params?.id) || 0;
      if (!id) return response(req, res, -100, "주문을 특정할 수 없습니다.", false);
      const state = await getCancelState(id);
      if (!state) return response(req, res, -100, "주문을 찾을 수 없습니다.", false);
      // 남의 브랜드 주문을 들여다볼 수 없다.
      if (!canWriteBrand(decode_user, state.trx?.brand_id)) return lowLevelException(req, res);
      return response(req, res, 100, "success", {
        cancelable: state.cancelable,
        // 출고 이후: 화면이 「출고된 주문 취소」 확인 칸을 보여 주고 shipped_confirm=1 을 붙여 실행한다
        shipped: state.shipped,
        cancelable_after_confirm: state.cancelable_after_confirm,
        trx_status: state.trx?.trx_status,
        all_canceled: state.all_canceled,
        // 고객이 낸 취소요청 내역. 화면이 수량을 미리 채운다.
        has_request: state.has_request,
        request_reason: state.request_reason,
        // 부분취소를 지원하는 결제수단인지. 아니면 화면이 버튼을 감춘다.
        partial_supported: PARTIAL_CANCEL_METHODS.includes(Number(state.trx?.trx_method)),
        lines: state.lines.map((l) => ({
          order_id: l.id, product_id: l.product_id, order_name: l.order_name,
          order_count: l.order_count, cancel_count: l.cancel_count,
          remain_count: l.remain_count, unit_price: l.unit_price, remain_amount: l.remain_amount,
          requested_count: l.requested_count,
          // 그 줄이 고른 옵션(주문 시점 스냅샷). 같은 상품을 옵션만 다르게 두 줄 주문하면
          // (사과 중과 2개 / 사과 대과 1개) 이름이 똑같아서, 이게 없으면 관리자는
          // 어느 줄을 취소하는지 알 수 없다 — 2026-09-09 점검에서 드러남.
          order_groups: 옵션스냅샷(l.order_groups),
          // 추가상품 줄 — 본상품을 다 고르면 화면이 함께 고른다(서버 cancel.js 추가상품함께 와 같은 규칙)
          is_addon: 추가상품줄인가(l),
        })),
      });
    } catch (err) {
      console.log(err);
      logger.error(errText(err));
      return response(req, res, -200, 서버오류문구(err), false);
    }
  },

  // 부분취소 실행.
  //
  // 화면은 **수량만** 보낸다. 금액은 서버가 transaction_orders 를 다시 읽어 계산한다 —
  // 화면이 보낸 금액을 믿으면 10만원 주문에 100만원 환불을 걸 수 있다.
  cancelPartial: async (req, res, next) => {
    try {
      const decode_user = checkLevel(req.cookies.token, 0, res);
      if (!decode_user || decode_user?.level < 10) return lowLevelException(req, res);
      const id = parseInt(req.params?.id) || 0;
      if (!id) return response(req, res, -100, "취소할 주문을 특정할 수 없습니다.", false);
      const { items, reason, idem_key, shipped_confirm, fault, ship_choice } = req.body;

      const state = await getCancelState(id);
      if (!state) return response(req, res, -100, "주문을 찾을 수 없습니다.", false);
      if (!canWriteBrand(decode_user, state.trx?.brand_id)) return lowLevelException(req, res);
      if (결제확인전(state.trx) && Number(decode_user?.level) < 50) {
        return response(req, res, -100, 결제확인전문구, false);
      }

      const method = Number(state.trx?.trx_method);
      if (!PARTIAL_CANCEL_METHODS.includes(method)) {
        // 정직하게 막는다. 지원 안 하는 PG 로 부분취소를 시도하면 전액이 취소돼 버린다.
        return response(req, res, -100,
          "이 결제수단은 부분취소를 지원하지 않습니다. 전체 취소만 가능합니다.", false);
      }

      const result = await cancelLines(id, {
        items, reason, idem_key,
        user_id: decode_user?.id ?? null,
        // 출고 이후 취소는 관리자가 확인 칸을 눌렀을 때만(cancel.js 가 다시 검사한다)
        allow_shipped: Number(shipped_confirm) === 1,
        actor: actorOf(decode_user, 'admin'),
        // 취소 사유(손님/판매자 사정)·배송비 처리(받지 않음/환불 없이 빼기) — cancel.js 취소계산 참고(2026-11-20)
        fault: fault === 'seller' ? 'seller' : 'buyer',
        ship_choice: ['waive', 'no_refund'].includes(ship_choice) ? ship_choice : null,
        // PG 호출은 여기서 주입한다. cancel.js 는 PG 를 모른다.
        pgCancel: async ({ trx, amount }) => {
          const creds = await getForspayCreds(trx.brand_id);
          if (!creds?.app_key) throw new Error("포스페이 결제모듈 설정이 없습니다.");
          return await forspayCancelTransaction({ app_key: creds.app_key, ord_num: 결제주문번호(trx), amount });
        },
        // 포스페이 콘솔에서 따로 취소한 금액이 우리 기록보다 많으면 멈춘다(두 번 환불 방지, 2026-11-20).
        pgPrecheck: async ({ trx, 이미현금 }) => 포스페이취소대조(trx, 이미현금),
      });
      if (!result?.ok) return response(req, res, -100, result?.message ?? "취소에 실패했습니다.", false);
      return response(req, res, 100, "success", result);
    } catch (err) {
      console.log(err);
      logger.error(errText(err));
      return response(req, res, -200, 서버오류문구(err), false);
    }
  },

  // 부분취소 미리보기 — 확인 단계가 정확한 환불액과 배송비 차감을 보이게(2026-11-20). 아무것도 바꾸지 않는다.
  //   빼야 할 배송비가 상품값보다 크면 need_ship_choice 를 실어 돌려준다(화면이 「배송비 받지 않음 / 환불 없이 빼기」를 고르게).
  cancelPreview: async (req, res, next) => {
    try {
      const decode_user = checkLevel(req.cookies.token, 0, res);
      if (!decode_user || decode_user?.level < 10) return lowLevelException(req, res);
      const id = parseInt(req.params?.id) || 0;
      if (!id) return response(req, res, -100, "주문을 특정할 수 없습니다.", false);
      const state = await getCancelState(id);
      if (!state) return response(req, res, -100, "주문을 찾을 수 없습니다.", false);
      if (!canWriteBrand(decode_user, state.trx?.brand_id)) return lowLevelException(req, res);
      const { items, fault, ship_choice } = req.body ?? {};
      const r = await 취소미리보기(id, {
        items,
        fault: fault === 'seller' ? 'seller' : 'buyer',
        ship_choice: ['waive', 'no_refund'].includes(ship_choice) ? ship_choice : null,
      });
      // 고를 것이 남은 경우도 화면이 읽어야 하므로 성공 응답에 싣는다
      if (!r.ok && r.need_ship_choice) return response(req, res, 100, "success", { need_ship_choice: true, merch_amount: r.상품가, delivery_planned: r.배송비, message: r.message });
      if (!r.ok) return response(req, res, -100, r.message ?? "계산하지 못했습니다.", false);
      return response(req, res, 100, "success", r);
    } catch (err) {
      console.log(err);
      logger.error(errText(err));
      return response(req, res, -200, 서버오류문구(err), false);
    }
  },

  payletterCallback: async (req, res, next) => {
    // 페이레터 서버→서버 콜백 (성공 시에만 호출). 반드시 {code:0} 으로 응답해야 함.
    try {
      const body = { ...req.query, ...req.body };
      const trx = (await readPool.query(`SELECT brand_id FROM transactions WHERE id=?`, [body.custom_parameter]))[0][0];
      const creds = trx ? await getPayletterCreds(trx.brand_id) : null;
      let status = {};
      try { status = await getStatusByOrderNo({ client_id: creds?.client_id, payment_key: creds?.payment_key, order_no: body.order_no }); } catch (e) { status = {}; }
      if (String(status?.status_code) !== '5') {
        return res.status(200).send({ code: -1, message: "결제 미완료 상태" });
      }
      await settlePayletterTransaction(body.custom_parameter, body);
      return res.status(200).send({ code: 0 });
    } catch (err) {
      console.log(err);
      logger.error(errText(err));
      return res.status(200).send({ code: -1, message: "콜백 처리 오류" });
    }
  },
  payletterReturn: async (req, res, next) => {
    // 결제창 종료 후 브라우저가 도달하는 URL. 상태조회로 재검증 후 프론트 결과페이지로 리다이렉트.
    const data = { ...req.query, ...req.body };
    let front = (data.front || "").toString().trim();
    if (front && !/^https?:\/\//.test(front)) front = `https://${front}`;
    const resultBase = `${front}/shop/auth/pay-result`;
    try {
      const trx = (await readPool.query(`SELECT brand_id FROM transactions WHERE id=?`, [data.custom_parameter]))[0][0];
      const creds = trx ? await getPayletterCreds(trx.brand_id) : null;
      let status = {};
      try { status = await getStatusByOrderNo({ client_id: creds?.client_id, payment_key: creds?.payment_key, order_no: data.order_no }); } catch (e) { status = {}; }
      if (String(status?.status_code) === '5') {
        await settlePayletterTransaction(data.custom_parameter, data);
        const q = new URLSearchParams({
          result_cd: '0000',
          ord_num: (data.order_no || '').toString(),
          buyer_name: (data.user_name || '').toString(),
          trx_dttm: (data.transaction_date || '').toString(),
        }).toString();
        return res.redirect(302, `${resultBase}?${q}`);
      }
      return res.redirect(302, `${resultBase}?result_cd=9999`);
    } catch (err) {
      console.log(err);
      logger.error(errText(err));
      return res.redirect(302, `${resultBase}?result_cd=9999`);
    }
  },
  forspayReturn: async (req, res, next) => {
    // 포스페이 결제창 종료 후 브라우저 도달 URL. 거래조회로 재검증 후 프론트 결과페이지로 리다이렉트.
    const data = { ...req.query, ...req.body };
    let front = (data.front || "").toString().trim();
    if (front && !/^https?:\/\//.test(front)) front = `https://${front}`;
    const resultBase = `${front}/shop/auth/pay-result`;
    // [진단·임시] 모바일 복귀에 실패 코드·사유가 실리는지 확인용 — 키 이름만 기록(값 없음). 확인 후 제거.
    try { logger.info('[forspay-diag] return keys: ' + Object.keys(data).join(',')); } catch (e) { /* 진단 로그는 결제를 절대 막지 않는다 */ }
    try {
      const transId = data.trans;
      const ord = (data.ord || data.ord_num || '').toString();
      // 주문은 주문번호(ord)로만 찾는다. 예전엔 주문은 trans 로, 승인 확인은 ord 로 따로 찾아서
      // 싼 주문 A 를 결제한 뒤 ?trans=<비싼 B>&ord=<A> 로 열면 B 가 결제완료가 됐다(2026-10-19 점검).
      // trans 는 이제 대조용으로만 쓴다 — 다르면 손대지 않는다. 취소 원장 행(is_cancel=1, 같은 ord_num)은 제외.
      const trx = ord ? (await readPool.query(
        `SELECT * FROM transactions WHERE ord_num=? AND IFNULL(is_cancel,0)=0 ORDER BY id DESC LIMIT 1`, [ord]))[0][0] : null;
      if (!trx || Number(trx.trx_method) !== 41 || (transId && String(transId) !== String(trx.id))) {
        logger.error(`[forspay return] 주문 대조 실패 — ord=${ord} trans=${transId} 찾은주문=${trx?.id ?? '-'}`);
        return res.redirect(302, `${resultBase}?result_cd=9999`);
      }
      // 판정은 PC 팝업(forspayVerify)과 같은 함수 하나로 한다 — 두 방식이 같은 기준으로 결과를 보여 주게(2026-11-06).
      const { result_cd, txn } = await 포스페이결과판정(trx, { 복귀코드원본: data.result_cd, 복귀문구: data.result_msg });
      const 주소값 = result_cd === '0000'
        ? { result_cd, ord_num: ord, buyer_name: (txn.buyer_name || '').toString(), trx_dttm: (txn.trx_dttm || '').toString() }
        : { result_cd, ord_num: ord };
      return res.redirect(302, `${resultBase}?${new URLSearchParams(주소값).toString()}`);
    } catch (err) {
      console.log(err);
      logger.error(errText(err));
      return res.redirect(302, `${resultBase}?result_cd=9999`);
    }
  },
  forspayCallback: async (req, res, next) => {
    // 포스페이 웹훅(noti_url). 승인/취소 통지 — 보조 경로다. 결제완료 확정은 복귀 때 거래조회가 먼저 하고(포스페이결과판정),
    // 여기서는 복귀를 놓친 승인과 포스페이 쪽 직권취소를 잡는다. 같은 확정을 다시 해도 바뀌지 않는다(멱등).
    // 웹훅은 늦게 오거나(실측 26~64초) 끝내 안 오기도 한다 — 이것만 믿고 복귀 때 확정을 빼면 결제완료가 늦어지거나 빠진다.
    // 응답은 200, 조회 실패는 503 으로 답해 재전송을 받는다.
    try {
      const body = { ...req.query, ...req.body };
      // [진단·임시] 포스페이 웹훅 payload 에 할부 필드가 실리는지 확인용 — 키 이름만 기록(값 없음). 확인 후 제거.
      try { logger.info('[forspay-diag] webhook body keys: ' + Object.keys(body || {}).join(',')); } catch (e) { /* 진단 로그는 결제를 절대 막지 않는다 */ }
      const ord = (body.ord_num ?? '').toString();
      // 포스페이 주문만 다룬다(무통장·페이레터 결제대기 주문을 이 경로로 건드리지 못하게). 취소 원장 행은 제외.
      const 주문찾기 = async (번호) => 번호 ? (await readPool.query(
        `SELECT * FROM transactions WHERE ord_num=? AND IFNULL(is_cancel,0)=0 ORDER BY id DESC LIMIT 1`, [번호]))[0][0] : null;
      let trx = await 주문찾기(ord);
      // 링크결제는 통지가 포스페이의 링크 번호(FPLINK…)로 온다 — 링크 기록으로 우리 주문을 찾는다(2026-12-23)
      const 링크줄 = trx ? null : await 링크찾기(ord);
      if (링크줄) trx = await 주문찾기(링크줄.pay_ord);
      if (!trx || Number(trx.trx_method) !== 41) return res.status(200).send({ ok: true });
      const creds = await getForspayCreds(trx.brand_id);
      // 서명 검증. sign_key 는 포스페이 쪽에서 '결제모듈(MID) 단위'로 관리된다(2026-09-03 답변) —
      // payload 의 mid 로 그 MID 의 키(forspay_config.sign_keys[mid])를 고르고, 없으면 모듈 공통 키(tid)를 쓴다.
      // 키가 없으면 포스페이는 timestamp·signature 를 빈 문자열로 보낸다 → 검증을 건너뛴다.
      const signKey = creds?.sign_keys?.[String(body.mid ?? '')] || creds?.sign_key;
      // 서명키를 받아 넣었다면 서명은 **필수**다. 예전엔 서명이 있을 때만 검사해서, 서명을 빼고 보내면 그냥 통과했다.
      if (signKey) {
        const ok = !!body.signature && forspayVerifySig({ sign_key: signKey, timestamp: body.timestamp, mid: body.mid, signature: body.signature });
        if (!ok) { logger.error(`forspay webhook signature ${body.signature ? 'mismatch' : 'missing'} — ord=${ord}`); return res.status(200).send({ ok: false }); }
      }
      if (String(body.is_cancel) === '1') {
        // 두 번 결제된 주문의 나머지 결제를 포스페이에서 환불한 통지 — 살아 있는 결제의 취소가 아니므로 주문을 건드리지 않는다
        if (링크줄 && String(trx.pay_link_ord ?? '') !== ord) {
          logger.info(`[forspay webhook] 이 주문의 결제가 아닌 링크의 취소 통지 — 주문은 그대로 ord=${ord} trans=${trx.id} 결제링크=${trx.pay_link_ord ?? '-'}`);
          return res.status(200).send({ ok: true });
        }
        // 취소 통지. 부분취소도 같은 모양(is_cancel=1, amount 음수)으로 오므로 금액을 봐야 한다 —
        // 예전엔 무조건 markCanceled(전체취소) 라, 우리가 부분취소한 뒤 되돌아온 웹훅이 주문 전체를 취소시켰을 것이다.
        // 서명키가 없는 동안엔 위조가 가능하므로, 포스페이 취소 레코드(cxl_seq≥1)로 실제 취소 합계를 확인한 뒤에만 반영한다.
        let cancelledTotal = null, cancelledAt = null;
        try {
          const r = await forspayGetCancelRecords({ app_key: creds?.app_key, ord_num: ord });
          cancelledTotal = r.cancelledTotal;
          cancelledAt = r.cancelledAt;
        } catch (e) {
          // 조회 실패(한도 초과 500·통신 오류)는 '받았다'고 답하지 않는다 — 포스페이가 몇 분에 걸쳐 다시 보낸다.
          // 예전엔 200 이라 재전송이 없어 3시간마다 도는 대조까지 밀렸다(2026-11-06).
          logger.error(`[forspay webhook] 취소 레코드 조회 실패 — 재전송 요청(503) ord=${ord}: ${errText(e)}`);
          return res.status(503).send({ ok: false });
        }
        if (trx.pay_group) {
          // 결제 묶음(여러 곳으로 배송) — 포스페이 취소 합계는 묶음 전체 것이다(2026-11-20).
          //   전액이면 묶음의 남은 주문을 모두 취소, 우리가 돌려준 것보다 많으면 확인 필요, 같으면 우리가 한 취소다.
          const 묶음 = await 묶음주문들(trx);
          const 합계 = 묶음금액(묶음);
          const 우리 = await 묶음현금환불(묶음);
          if (합계 > 0 && cancelledTotal >= 합계) {
            for (const r of 묶음) {
              if (Number(r.is_cancel_trans) === 1) continue;
              await markCanceled(r.id, { actor: { type: 'system' }, note: '포스페이 취소 통지(묶음 전액)', cancelled_at: cancelledAt });
            }
          } else if (cancelledTotal > 우리) {
            logger.error(`[forspay webhook] 묶음 부분취소가 우리 기록보다 큼 묶음=${trx.pay_group} 포스페이=${cancelledTotal} 우리=${우리}/${합계} — 자동 반영 안 함, 확인 필요`);
          }
          return res.status(200).send({ ok: true });
        }
        const orderAmount = Math.abs(Number(trx.amount) || 0);
        if (cancelledTotal >= orderAmount && orderAmount > 0) {
          // 전액 취소 확인 → 관리자 취소와 똑같이 처리(부수처리는 멱등이라 겹쳐도 두 번 움직이지 않는다)
          await markCanceled(trx.id, { actor: { type: 'system' }, note: '포스페이 취소 통지(전액)', cancelled_at: cancelledAt });
        } else if (cancelledTotal > 0) {
          // 부분취소: 우리 쪽에서 실행한 것이면 이미 cancelLines 가 반영했다(멱등). 상위(OMS)에서 한 부분취소는
          // 어느 줄인지 알 수 없으므로 자동 반영하지 않고 기록만 남긴다 — 사람이 확인해 처리한다.
          logger.error(`[forspay webhook] 부분취소 통지 ord=${ord} trans=${trx.id} 취소합계=${cancelledTotal}/${orderAmount} — 자동 반영 안 함, 확인 필요`);
        } else {
          logger.error(`[forspay webhook] 취소 통지인데 포스페이에 취소 레코드가 없음 — 무시 ord=${ord}`);
        }
        return res.status(200).send({ ok: true });
      }
      // 승인: **거래조회 결과만** 믿는다. 예전엔 `|| body.result_cd === '0000'` 이 있어서
      // 위조 요청 { ord_num, result_cd:'0000' } 한 번으로 돈 없이 결제완료가 됐다(2026-10-19 점검).
      // 웹훅 본문에서는 카드번호(거래조회엔 없음)만 보강용으로 받는다.
      // 조회 실패(한도 초과 500·통신 오류·시간초과)면 503 으로 답해 포스페이가 다시 보내게 한다(2026-11-06).
      // 예전엔 실패해도 200 이라 재전송이 없어, 결제완료가 3시간마다 도는 대조까지 밀렸다(그 사이 1시간이면 미완료로 내려간다).
      // 거래 없음(409/404)은 다시 물어도 같으니 200. 응답 기한(약 15초) 안에 끝나게 조회는 8초로 끊는다.
      let txn = {};
      try { txn = await forspayGetTransaction({ app_key: creds?.app_key, ord_num: ord, cxl_seq: 0, timeout: 8000 }); } catch (e) {
        const st = e?.response?.status;
        if (st === 409 || st === 404) return res.status(200).send({ ok: true });
        logger.error(`[forspay webhook] 승인 조회 실패 — 재전송 요청(503) ord=${ord}: ${st ?? e?.code ?? ''}`);
        return res.status(503).send({ ok: false });
      }
      if (txn?.status === 'approved') {
        // 링크는 먼저 링크 쪽 규칙(두 번 결제 확인)을 거친다. 이어서 부르는 정산은 카드번호 보강용이다(이미 확정됐으면 그것만 한다)
        if (링크줄) await 링크결제반영(링크줄, { app_key: creds?.app_key, 정산: settleForspayTransaction, txn });
        if (!링크줄 || await 이결제로확정됐나(trx.id, ord)) await settleForspayTransaction(trx.id, txn, { card_num: body.card_num });
      }
      return res.status(200).send({ ok: true });
    } catch (err) {
      // DB 오류 등 — 확정·부수처리는 멱등이라 다시 받아도 두 번 움직이지 않는다. 재전송을 받는다.
      console.log(err);
      logger.error(errText(err));
      return res.status(503).send({ ok: false });
    }
  },
  forspayConfirm: async (req, res, next) => {
    // 결제결과 페이지에서 호출하는 '거래조회 기반 서버 확정'.
    //
    // 왜 필요한가:
    //   브라우저가 전하는 결과(return_url 의 result_cd·FORSPAY_RESULT)는 위조할 수 있어 그대로 믿지 않는다 —
    //   서버가 거래조회로 승인을 확인해야 정산한다(그게 결제완료 확정의 주된 길이다, 웹훅은 보조).
    //   특히 PC 팝업 흐름은 FORSPAY_RESULT 수신 후 프론트 결과페이지로 바로 가서
    //   backend /forspay/return(정산)을 건너뛴다 → 승인됐는데 결제대기로 남는다.
    //   결과페이지가 이 API 로 거래조회해 approved 면 정산(멱등·원자적)하여 그 구멍을 메운다.
    //   (모바일 리다이렉트는 이미 return 에서 정산되므로 여기선 멱등 no-op)
    //
    // 응답 규약: '확정 시도 자체'는 항상 성공(result>0)으로 돌려주고, 실제 정산 여부는
    //   data.settled 로 알린다. 그래야 프론트가 불필요한 에러 토스트를 안 띄우고, 실패해도
    //   결과페이지가 URL 파라미터 기준으로 정상 표시된다. 개인정보는 반환하지 않는다.
    try {
      const ord = (req.body?.ord_num ?? req.query?.ord_num ?? '').toString();
      const fail = (extra = {}) => response(req, res, 100, 'success', { settled: false, result_cd: '9999', ...extra });
      if (!ord) return fail();
      const trx = (await readPool.query(
        `SELECT * FROM transactions WHERE ord_num=? AND IFNULL(is_cancel,0)=0 ORDER BY id DESC LIMIT 1`, [ord]))[0][0];
      if (!trx || Number(trx.trx_method) !== 41) return fail(); // 없거나 포스페이 아님 → 손대지 않음
      if (Number(trx.is_cancel_trans) === 1) return fail();      // 취소된 건은 정산 안 함
      // 이미 정산됐거나 그 뒤로 진행된 주문(출고·배송·취소요청)은 그대로 둔다. 예전엔 5 만 봐서, 결과 화면을
      // 새로고침하면 출고된 주문이 '결제완료'로 되돌아가고 포인트가 또 쌓였다(2026-10-19 점검).
      if (Number(trx.trx_status) >= 5 || Number(trx.trx_status) === 1) return response(req, res, 100, 'success', { settled: true, result_cd: '0000' });
      const creds = await getForspayCreds(trx.brand_id);
      let txn = {};
      try { txn = await forspayGetTransaction({ app_key: creds?.app_key, ord_num: ord, cxl_seq: 0, timeout: 8000 }); } catch (e) { txn = {}; }
      if (txn?.status === 'approved' && await settleForspayTransaction(trx.id, txn)) { // 멱등·원자적·대조
        return response(req, res, 100, 'success', { settled: true, result_cd: '0000' });
      }
      return fail(); // 아직 승인 안 됨 / 조회 실패 → 정산 보류(웹훅·재방문·대사가 나중에)
    } catch (err) {
      logger.error(errText(err));
      return response(req, res, 100, 'success', { settled: false, result_cd: '9999' });
    }
  },
  forspayVerify: async (req, res, next) => {
    // PC 팝업 결제의 결과 판정. 팝업은 결과를 주문서 화면에 메시지로 보내 우리 서버(forspayReturn)를 거치지 않는다 —
    // 결과 화면이 이 API 를 불러 모바일과 **같은 판정(포스페이결과판정)**으로 보여 줄 코드를 받는다(2026-11-06).
    // 팝업이 준 코드는 실패·취소 구분에만 쓰고, 승인은 거래조회로만 판단한다. 비회원도 부르므로 로그인을 요구하지 않는다.
    // 항상 성공으로 답하고 판정은 data.result_cd 로 — 판정 자체가 실패하면 '모름'(0001)이다.
    try {
      const ord = (req.body?.ord_num ?? '').toString().slice(0, 100);
      const 결과 = (result_cd, extra = {}) => response(req, res, 100, 'success', { result_cd, ...extra });
      if (!ord) return 결과('9999');
      const trx = (await readPool.query(
        `SELECT * FROM transactions WHERE ord_num=? AND IFNULL(is_cancel,0)=0 ORDER BY id DESC LIMIT 1`, [ord]))[0][0];
      if (!trx || Number(trx.trx_method) !== 41) return 결과('9999');
      // 이미 결제완료 이후 단계(출고·배송·취소요청) — 다시 물을 것 없이 성공
      if (Number(trx.trx_status) >= 5 || Number(trx.trx_status) === 1) return 결과('0000');
      if (Number(trx.is_cancel_trans) === 1) return 결과('9999');
      const { result_cd, txn } = await 포스페이결과판정(trx, { 복귀코드원본: req.body?.code, 복귀문구: req.body?.message });
      return 결과(result_cd, result_cd === '0000' ? { trx_dttm: (txn?.trx_dttm || '').toString() } : {});
    } catch (err) {
      logger.error(errText(err));
      return response(req, res, 100, 'success', { result_cd: '0001' });
    }
  },
  // ── 링크결제 기다리는 화면(2026-12-23) ──────────────────────────────────────
  // 비회원도 쓰므로 로그인을 요구하지 않는다. 대신 주문을 만든 응답에 실린 token 이 맞아야 한다(주문번호만으로는 안 된다).
  // 상태 묻기는 몇 초마다 온다 — 포스페이에 실제로 묻는 간격은 링크상태()가 정한다.
  forspayLinkStatus: async (req, res, next) => {
    try {
      const { trx, 도구 } = await 링크주문읽기(req);
      if (!trx) return response(req, res, 100, 'success', { state: 'none' });
      const s = await 링크상태(trx, 도구);
      return response(req, res, 100, 'success', { state: s.state, remain_sec: s.remain_sec ?? 0, retry: !!s.retry, issue: s.issue });
    } catch (err) {
      logger.error(errText(err));
      return response(req, res, 100, 'success', { state: 'unknown' });   // 화면은 그대로 두고 다음에 다시 묻는다
    }
  },
  forspayLinkReissue: async (req, res, next) => {
    try {
      const { trx, 도구 } = await 링크주문읽기(req);
      if (!trx) return response(req, res, -100, '주문을 찾을 수 없습니다.', false);
      const 주문들 = await 묶음주문들(trx);
      const amount = 묶음금액(주문들);
      const r = await 링크다시받기(trx, { ...도구, amount });
      if (r?.ok === false) return response(req, res, -100, r.message, false);
      const 문자 = r?.url ? await 링크문자({ req, brand_id: trx.brand_id, trans_ids: 주문들.map((t) => t.id), pay_ord: 우리결제번호(trx), 링크: r, amount, buyer_name: trx.buyer_name }) : {};
      return response(req, res, 100, 'success', { ...r, ...문자 });
    } catch (err) {
      logger.error(errText(err));
      return response(req, res, -200, '새 링크를 만들지 못했습니다. 잠시 후 다시 시도해 주세요.', false);
    }
  },
  forspayLinkClose: async (req, res, next) => {
    try {
      const { trx, 도구 } = await 링크주문읽기(req);
      if (!trx) return response(req, res, -100, '주문을 찾을 수 없습니다.', false);
      const r = await 링크그만두기(trx, { ...도구,
        주문정리: async (지금) => 결제대기정리((await 묶음주문들(지금)).filter((t) => Number(t.trx_status) === 0),
          '손님이 링크결제를 그만두고 주문서로 돌아감', { type: 'customer' }) });
      if (r?.ok === false) return response(req, res, -100, r.message, false);
      return response(req, res, 100, 'success', r);
    } catch (err) {
      logger.error(errText(err));
      return response(req, res, -200, '링크 상태를 확인하지 못했습니다. 잠시 후 다시 시도해 주세요.', false);
    }
  },
  // 결제 링크를 문자로 (다시) 보내기. 주소는 서버에 없어 화면이 돌려준다 — 우리가 이 주문에 만들어 준 주소일 때만 보낸다.
  forspayLinkSms: async (req, res, next) => {
    try {
      const { trx } = await 링크주문읽기(req);
      if (!trx) return response(req, res, -100, '주문을 찾을 수 없습니다.', false);
      const pay_ord = 우리결제번호(trx), url = (req.body?.url ?? '').toString().slice(0, 500);
      const 것 = await 보낼링크(trx);
      if (!것 || !주소서명맞나(pay_ord, 것.issue, url, req.body?.sig)) return response(req, res, 100, 'success', { result: 'closed' });
      const 주문들 = await 묶음주문들(trx);
      const result = await 링크문자보내기({ req, brand_id: trx.brand_id, trans_ids: 주문들.map((t) => t.id), pay_ord, issue: 것.issue, url,
        amount: 묶음금액(주문들), remain_sec: 것.remain_sec, buyer_name: trx.buyer_name, phone: (req.body?.phone ?? '').toString().slice(0, 30) });
      return response(req, res, 100, 'success', { result });
    } catch (err) {
      logger.error(errText(err));
      return response(req, res, 100, 'success', { result: 'failed' });
    }
  },
  forspayFailReason: async (req, res, next) => {
    // 결제결과 페이지가 보내는 '결제창 실패 사유'. 주문 이력에 한 줄 남겨 「결제실패/미완료」 목록에 보여 준다.
    // 주문 상태는 바꾸지 않는다. 비회원도 부르므로 로그인을 요구하지 않는 대신,
    // 포스페이 미결제 주문·주문 직후·몇 줄까지만 받는다. 항상 성공으로 답한다(손님 화면에 오류를 띄우지 않게).
    try {
      const ord = (req.body?.ord_num ?? '').toString().slice(0, 100);
      const code = (req.body?.code ?? '').toString();
      const message = await 결제창사유저장(ord, code, req.body?.message);
      return response(req, res, 100, 'success', { message });
    } catch (err) {
      logger.error(errText(err));
      return response(req, res, 100, 'success', {});
    }
  },
};

// 브랜드별 페이레터 인증정보를 payment_modules(trx_type=40)에서 조회
//  MID=client_id, 결제키(pay_key)=결제 API키, TID=조회 API키
async function getPayletterCreds(brand_id) {
  let rows = await readPool.query(
    `SELECT mid, pay_key, tid FROM payment_modules WHERE brand_id=? AND trx_type=40 ORDER BY id DESC LIMIT 1`,
    [brand_id]
  );
  let m = rows[0][0];
  if (!m) return null;
  return { client_id: m.mid, payment_key: m.pay_key, search_key: m.tid };
}

// 페이레터 거래 확정(멱등): 상태조회로 완료 확인된 거래를 결제완료 처리 + 포인트 적립
async function settlePayletterTransaction(transId, data = {}) {
  if (!transId) return false;
  let rows = await readPool.query(`SELECT * FROM transactions WHERE id=?`, [transId]);
  let trx = rows[0][0];
  if (!trx) return false;
  if (trx.trx_status == 5) return true; // 이미 확정됨(중복 콜백/리턴 방지)

  let trx_dttm = (data.transaction_date || '').toString();
  let trx_dt = trx_dttm.includes(' ') ? trx_dttm.split(' ')[0] : trx_dttm;
  let trx_tm = trx_dttm.includes(' ') ? trx_dttm.split(' ')[1] : '';

  await updateQuery('transactions', {
    trx_id: data.tid ?? trx.trx_id,
    appr_num: (data.cid ?? '').toString(),
    card_num: (data.card_info ?? '').toString(),
    trx_dt,
    trx_tm,
    trx_status: 5,
  }, transId);
  await logTrx({ trans_id: transId, brand_id: trx.brand_id, kind: 'approve', from_status: Number(trx.trx_status), to_status: 5, actor: { type: 'system' }, note: '페이레터 승인 확정' });
  await 늦은승인정리(trx, { note: '페이레터' });
  새주문알림예약(transId); // 이 함수는 읽고-쓰기라 경합에 샌다 — 두 번 불려도 알림톡 기록의 UNIQUE 가 한 번만 보낸다

  // 포인트 적립 (기존 pays.result 성공 로직과 동일)
  let brandRows = await readPool.query(`SELECT * FROM brands WHERE id=?`, [trx.brand_id]);
  let brand = brandRows[0][0];
  let setting = JSON.parse(brand?.setting_obj ?? '{}');
  // 적립은 정책 함수 한 곳에서 센다(적립률 상한·음수 방어가 거기 있다).
  let point = 적립예정({ dns: { setting_obj: setting }, 결제금액: trx.amount });
  if (point > 0) {
    await insertQuery('points', {
      brand_id: trx.brand_id,
      user_id: trx.user_id,
      sender_id: 0,
      point,
      type: 0,
      trans_id: transId,
    });
  }
  return true;
}

// 브랜드별 포스페이 인증정보를 payment_modules(trx_type=41)에서 조회
//  결제키(pay_key)=App key, MID=pg_provider_id(기본), TID=sign_key(선택)
//  forspay_config(JSON, 선택)=수단별 PG 라우팅. 컬럼이 없어도 안전하도록 SELECT *.
async function getForspayCreds(brand_id) {
  let rows = await readPool.query(
    `SELECT * FROM payment_modules WHERE brand_id=? AND trx_type=41 ORDER BY id DESC LIMIT 1`,
    [brand_id]
  );
  let m = rows[0][0];
  if (!m) return null;
  // 수단별 PG 지정값(provider) 파싱: { card:1, wechat:4, ... }
  let method_provider = {};
  try {
    const cfg = m.forspay_config ? JSON.parse(m.forspay_config) : {};
    const methods = cfg?.methods || {};
    for (const k of Object.keys(methods)) {
      const p = methods[k]?.provider;
      if (p !== undefined && p !== null && String(p).trim() !== '') method_provider[k] = p;
    }
  } catch (e) { method_provider = {}; }
  // MID별 웹훅 서명키: forspay_config.sign_keys = { "<mid>": "<sign_key>", ... } (포스페이가 결제모듈 단위로 관리)
  let sign_keys = {}, link_on = false;
  try {
    const cfg = m.forspay_config ? JSON.parse(m.forspay_config) : {};
    sign_keys = cfg?.sign_keys || {};
    link_on = cfg?.methods?.link?.enabled === true;   // 링크결제 권한이 있는 키를 넣고 켠 몰
  } catch (e) { sign_keys = {}; }
  return { app_key: m.pay_key, pg_provider_id: m.mid, sign_key: m.tid, sign_keys, method_provider, link_on };
}

// 링크결제 시작 — 주문은 이미 결제대기로 저장돼 있다. 실패하면 부르는 쪽이 주문을 정리한다.
async function 링크결제시작({ req, creds, brand_id, trans_ids, pay_ord, amount, item_name, buyer_name }) {
  if (!creds?.link_on || !(await 링크준비됨())) {
    logger.error(`[링크결제] 켜지 않은 몰의 요청 brand_id=${brand_id}`);
    return { ok: false, message: '이 쇼핑몰에서 사용할 수 없는 결제수단입니다.' };
  }
  if (!(Number(amount) > 0)) return { ok: false, message: 결제시작실패문구 };
  try {
    const 링크 = await 링크만들기({ app_key: creds.app_key, brand_id, pay_ord, amount, item_name, buyer_name });
    const 문자 = await 링크문자({ req, brand_id, trans_ids, pay_ord, 링크, amount, buyer_name });
    return { ok: true, data: { checkout_mode: 'payment_link', pay_ord, link_url: 링크.url, link_remain_sec: 링크.remain_sec, link_issue: 링크.issue, link_token: 링크토큰(pay_ord), ...문자 } };
  } catch (e) {
    // 951 = 키에 링크결제 권한이 없음 · 1000 = 포스페이에서 링크결제가 꺼져 있음
    logger.error(`[링크결제] 링크 만들기 실패 brand_id=${brand_id} trans_id=${trans_ids?.[0]} amount=${amount} ${errText(e)}`);
    return { ok: false, message: 결제시작실패문구 };
  }
}

// 새로 만든 링크를 손님이 적은 번호(link_phone)로 보내고 화면에 줄 것을 만든다. 번호가 없으면 보내지 않는다.
//   link_sig = 나중에 「문자 다시 보내기」를 할 때 이 주소가 우리가 만든 것임을 보이는 값(link-sms.js 주소서명)
//   link_sms = 보낸 결과. 문자가 안 가도 링크는 그대로 준다.
async function 링크문자({ req, brand_id, trans_ids, pay_ord, 링크, amount, buyer_name }) {
  if (!문자설정됨()) return {};
  const phone = (req.body?.link_phone ?? '').toString().trim().slice(0, 30);
  return {
    link_sig: 주소서명(pay_ord, 링크.issue, 링크.url),
    link_sms: phone ? await 링크문자보내기({ req, brand_id, trans_ids, pay_ord, issue: 링크.issue, url: 링크.url, amount, remain_sec: 링크.remain_sec, buyer_name, phone }) : '',
  };
}

// 기다리는 화면의 요청에서 주문을 찾는다. token 이 틀리면 없는 주문과 똑같이 답한다.
async function 링크주문읽기(req) {
  const ord = (req.body?.ord_num ?? '').toString().slice(0, 100);
  if (!ord || !링크토큰맞나(ord, req.body?.token)) return {};
  const [[trx]] = await writePool.query(
    `SELECT * FROM transactions WHERE ord_num=? AND trx_method=41 AND IFNULL(is_cancel,0)=0 ORDER BY id DESC LIMIT 1`, [ord]);
  if (!trx || 우리결제번호(trx) !== ord) return {};
  const creds = await getForspayCreds(trx.brand_id);
  return { trx: decRow('transactions', trx), 도구: { app_key: creds?.app_key, 정산: settleForspayTransaction } };
}

// 이 주문이 바로 이 링크 번호로 확정됐는가(두 번 결제된 주문의 나머지 통지가 카드번호를 덮지 않게)
async function 이결제로확정됐나(trans_id, link_ord) {
  const [[r]] = await writePool.query(`SELECT pay_link_ord FROM transactions WHERE id=?`, [trans_id]);
  return String(r?.pay_link_ord ?? '') === String(link_ord);
}

// 1분마다(utils.js/schedules/index.js)
const 링크정기확인실행 = () => 링크정기확인({
  정산: settleForspayTransaction,
  키찾기: async (brand_id) => (await getForspayCreds(brand_id))?.app_key ?? null,
});

// 포스페이 거래 확정(멱등). **포스페이 거래조회 결과(txn)만** 근거로 쓴다 — 웹훅 본문·주소 파라미터는 믿지 않는다.
//  ① txn.status === 'approved'
//  ② txn.ord_num 이 이 주문의 주문번호와 같다 — 남의 승인을 이 주문에 씌우지 못하게
//  ③ txn.amount 가 이 주문 금액과 같다
//  ④ 포스페이 주문이고, 결제대기(0)·결제실패/미완료(-1, 늦은 승인)일 때만 5 로 바꾼다 —
//     출고·배송·취소요청·취소된 주문을 '결제완료'로 되돌리지 않는다(예전엔 trx_status<>5 만 봐서 되돌아갔다).
// 반환: 결제완료(또는 그 뒤 단계)이면 true, 확정하지 못했으면 false.
// extra.card_num: 웹훅 본문의 카드번호(거래조회 응답엔 없다) — 보강용.
async function settleForspayTransaction(transId, txn = {}, extra = {}) {
  if (!transId) return false;
  let rows = await readPool.query(`SELECT * FROM transactions WHERE id=?`, [transId]);
  let trx = rows[0][0];
  if (!trx) return false;
  const data = { ...txn, card_num: extra?.card_num ?? txn?.card_num };
  // [진단·임시] 포스페이 응답(거래조회 txn 또는 웹훅 body 병합)에 할부 필드가 오는지 확인용.
  // 값이 아니라 '키 이름'만 기록한다(개인정보 노출 없음). 필드명 확인 후 이 줄을 제거할 것.
  try { logger.info('[forspay-diag] settle data keys: ' + Object.keys(data || {}).join(',')); } catch (e) { /* 진단 로그는 결제를 절대 막지 않는다 */ }
  if (Number(trx.trx_method) !== 41 || Number(trx.is_cancel) === 1) return false;
  // 결제 묶음(여러 곳으로 배송) — 승인 하나로 묶음의 주문 전부를 확정한다(2026-11-20)
  if (trx.pay_group) return await 묶음정산(trx, txn, data);
  if (Number(trx.trx_status) >= 5) {
    // 이미 확정됐거나 그 뒤 단계(출고·배송) — 상태는 건드리지 않는다. 단, 카드번호는 거래조회 응답엔 없고
    // 웹훅에만 있으므로 리턴 경로가 먼저 확정해 카드번호가 비어있으면, 뒤늦게 온 웹훅 데이터로 1회 보강한다.
    if (!trx.card_num && data.card_num) {
      await updateQuery('transactions', { card_num: String(data.card_num) }, transId);
    }
    return true;
  }
  if (![0, -1].includes(Number(trx.trx_status)) || Number(trx.is_cancel_trans) === 1) return false;
  if (txn?.status !== 'approved') return false;
  // 링크결제는 포스페이 주문번호가 링크 번호(FPLINK…)다 — 우리가 이 주문에 만들어 준 링크로 기록돼 있을 때만 받아들인다
  const 링크번호 = await 링크승인번호(trx, txn);
  if (!링크번호 && String(txn?.ord_num ?? '') !== String(trx.ord_num ?? '')) {
    logger.error(`[forspay 정산] 주문번호 불일치 — 거부 trans=${transId} 주문=${trx.ord_num} 승인=${txn?.ord_num}`);
    return false;
  }
  if (Number(txn?.amount) !== Number(trx.amount)) {
    logger.error(`[forspay 정산] 금액 불일치 — 거부 trans=${transId} 주문금액=${trx.amount} 승인금액=${txn?.amount}`);
    return false;
  }

  let trx_dttm = (data.trx_dttm || '').toString();
  let trx_dt = trx_dttm.includes(' ') ? trx_dttm.split(' ')[0] : trx_dttm;
  let trx_tm = trx_dttm.includes(' ') ? trx_dttm.split(' ')[1] : '';

  // 원자적 정산: trx_status<>5 인 행만 5로 바꾼다. '실제로 우리가 바꾼 행'일 때만 적립한다.
  // 정산을 부르는 경로가 셋(브라우저 return · noti 웹훅 · 결과페이지 confirm)이라 동시에 와도
  // 딱 한 번만 정산·적립되게 하는 방어다. (위 fast-path 는 읽고-쓰기라 경합에 새므로 여기서 못박는다)
  const [settleRes] = await writePool.query(
    `UPDATE transactions
        SET ${링크번호 ? 'pay_link_ord=?, ' : ''}trx_id=?, appr_num=?, card_num=?, trx_dt=?, trx_tm=?, trx_status=5
      WHERE id=? AND trx_status IN (0, -1) AND IFNULL(is_cancel_trans,0)=0`,
    [
      ...(링크번호 ? [링크번호] : []),
      data.trx_id ?? trx.trx_id,
      (data.appr_num ?? '').toString(),
      (data.card_num ?? '').toString(),
      trx_dt,
      trx_tm,
      transId,
    ]
  );
  if (!settleRes?.affectedRows) {
    // 그 사이 다른 경로가 먼저 정산함 → 중복 적립을 막고 여기서 끝낸다.
    return true;
  }
  await logTrx({ trans_id: transId, brand_id: trx.brand_id, kind: 'approve', from_status: Number(trx.trx_status), to_status: 5, actor: { type: 'system' }, note: 링크번호 ? '포스페이 승인 확정(링크결제)' : '포스페이 승인 확정' });
  await 늦은승인정리(trx, { note: '포스페이' });
  새주문알림예약(transId); // 가맹점 새 주문 알림톡(켜진 몰만, 응답은 안 기다림)

  // 포인트 적립 (우리가 방금 정산을 확정한 경우에만 — 위 affectedRows 로 1회 보장)
  let brandRows = await readPool.query(`SELECT * FROM brands WHERE id=?`, [trx.brand_id]);
  let brand = brandRows[0][0];
  let setting = JSON.parse(brand?.setting_obj ?? '{}');
  // 적립은 정책 함수 한 곳에서 센다(적립률 상한·음수 방어가 거기 있다).
  let point = 적립예정({ dns: { setting_obj: setting }, 결제금액: trx.amount });
  if (point > 0) {
    await insertQuery('points', {
      brand_id: trx.brand_id,
      user_id: trx.user_id,
      sender_id: 0,
      point,
      type: 0,
      trans_id: transId,
    });
  }
  return true;
}

// 승인이 이 주문의 결제링크로 난 것이면 그 링크 번호, 아니면 null. 우리 주문번호로 난 승인(결제창)은 물어보지 않는다.
async function 링크승인번호(trx, txn) {
  const 번호 = String(txn?.ord_num ?? '');
  if (!번호 || 번호 === 우리결제번호(trx)) return null;
  return (await 이주문의링크인가(trx, 번호)) ? 번호 : null;
}

// 묶음 정산 — settleForspayTransaction 과 같은 규칙을 묶음 기준으로(2026-11-20).
//  ① 승인 주문번호 = 묶음 번호  ② 승인 금액 = 묶음 주문 금액 합  ③ 결제대기(0)·미완료(-1)인 주문만 원자적으로 5 로.
//  적립·늦은승인정리는 「실제로 우리가 바꾼 주문」마다 한 번. 반환: 묶음 주문이 모두 결제완료(또는 그 뒤)면 true.
async function 묶음정산(trx, txn, data) {
  const rows = await 묶음주문들(trx);
  if (!rows.length) return false;
  const 다됨 = () => rows.every((r) => Number(r.trx_status) >= 5 || Number(r.trx_status) === 1 || Number(r.is_cancel_trans) === 1);
  // 카드번호는 거래조회 응답엔 없고 웹훅에만 온다. 복귀·confirm 이 먼저 확정했으면 비어 있으므로 뒤늦게 온 웹훅으로 한 번 채운다
  //   (단건 settleForspayTransaction 과 같은 보강 — 묶음에는 빠져 있어 묶음 주문 카드번호가 전부 빈 칸이었다, 2026-11-22 점검)
  const 카드번호 = String(data?.card_num ?? '').trim();
  if (카드번호) {
    const 빈줄 = rows.filter((r) => (Number(r.trx_status) >= 5 || Number(r.trx_status) === 1) && !r.card_num).map((r) => Number(r.id));
    if (빈줄.length) {
      await writePool.query(`UPDATE transactions SET card_num=? WHERE id IN (${빈줄.map(() => '?').join(',')}) AND (card_num IS NULL OR card_num='')`, [카드번호, ...빈줄]);
    }
  }
  if (다됨()) return true;
  if (txn?.status !== 'approved') return false;
  const 링크번호 = await 링크승인번호(trx, txn);   // 링크결제면 링크 번호로 승인된다(단건과 같은 규칙)
  if (!링크번호 && String(txn?.ord_num ?? '') !== String(trx.pay_group)) {
    logger.error(`[forspay 정산·묶음] 주문번호 불일치 — 거부 묶음=${trx.pay_group} 승인=${txn?.ord_num}`);
    return false;
  }
  const 합계 = 묶음금액(rows);
  if (Number(txn?.amount) !== 합계) {
    logger.error(`[forspay 정산·묶음] 금액 불일치 — 거부 묶음=${trx.pay_group} 묶음합계=${합계} 승인금액=${txn?.amount}`);
    return false;
  }
  const trx_dttm = (data.trx_dttm || '').toString();
  const trx_dt = trx_dttm.includes(' ') ? trx_dttm.split(' ')[0] : trx_dttm;
  const trx_tm = trx_dttm.includes(' ') ? trx_dttm.split(' ')[1] : '';
  let setting = null;
  let 바꾼수 = 0;
  for (const r of rows) {
    if (![0, -1].includes(Number(r.trx_status)) || Number(r.is_cancel_trans) === 1) continue;
    const [바꿈] = await writePool.query(
      `UPDATE transactions SET ${링크번호 ? 'pay_link_ord=?, ' : ''}trx_id=?, appr_num=?, card_num=?, trx_dt=?, trx_tm=?, trx_status=5
        WHERE id=? AND trx_status IN (0, -1) AND IFNULL(is_cancel_trans,0)=0`,
      [...(링크번호 ? [링크번호] : []), data.trx_id ?? r.trx_id, (data.appr_num ?? '').toString(), (data.card_num ?? '').toString(), trx_dt, trx_tm, r.id]);
    if (!바꿈?.affectedRows) continue;
    바꾼수 += 1;
    await logTrx({ trans_id: r.id, brand_id: r.brand_id, kind: 'approve', from_status: Number(r.trx_status), to_status: 5, actor: { type: 'system' },
      note: `포스페이 승인 확정(묶음 ${rows.length}곳 중 ${rows.findIndex((x) => Number(x.id) === Number(r.id)) + 1})` });
    await 늦은승인정리(r, { note: '포스페이' });
    if (Number(r.user_id) > 0) {
      if (!setting) {
        const [[brand]] = await readPool.query(`SELECT setting_obj FROM brands WHERE id=?`, [r.brand_id]);
        setting = JSON.parse(brand?.setting_obj ?? '{}');
      }
      const point = 적립예정({ dns: { setting_obj: setting }, 결제금액: r.amount });
      if (point > 0) await insertQuery('points', { brand_id: r.brand_id, user_id: r.user_id, sender_id: 0, point, type: 0, trans_id: r.id });
    }
  }
  // 묶음은 결제가 하나라 알림도 한 번(묶음 번호 기준) — 우리가 실제로 바꾼 주문이 있을 때만
  if (바꾼수 > 0) 새주문알림예약(trx.id);
  return true;
}

function generateArrayWithSum(products_ = [], targetSum = 0) {
  if (products_.length == 0) {
    return [];
  }
  let products = products_;
  products = products.sort((a, b) => {
    if (a.product_sale_price > b.product_sale_price) return -1
    if (a.product_sale_price < b.product_sale_price) return 1
    return 0
  })
  // 난수 생성 함수
  function getRandomInt(min, max) {
    return Math.floor(Math.random() * (max - min + 1)) + min;
  }

  // 원하는 합에 도달할 때까지 임의의 숫자를 반복해서 추가
  let currentSum = 0;
  let resultArray = [];
  while (currentSum < targetSum) {
    if ((targetSum - currentSum) < 10000) {
      break;
    }
    let find_items = products.filter(el => parseInt(el?.product_sale_price) <= (targetSum - currentSum));
    let price = find_items[0]?.product_sale_price;
    let same_price_product_list = find_items.filter(el => el?.product_sale_price == price);
    let randomNumberIndex = getRandomInt(0, same_price_product_list.length - 1);
    let randomNumber = same_price_product_list[randomNumberIndex]?.product_sale_price;
    resultArray.push(same_price_product_list[randomNumberIndex]);
    currentSum += randomNumber;
    if ((targetSum - currentSum) <= 10000) {
      let last_find_items = products.filter(el => el?.product_sale_price <= (targetSum - currentSum))
      if (last_find_items.length > 0) {
        resultArray.push(last_find_items[0]);
        currentSum += last_find_items[0]?.product_sale_price;
      }
      break;
    }
  }
  let remain = targetSum - currentSum;
  let result = [];
  for (var i = 0; i < resultArray.length; i++) {
    let find_index = _.findIndex(result, { id: parseInt(resultArray[i]?.id) });
    if (find_index >= 0) {
      result[find_index].order_count++;
      result[find_index].order_amount += resultArray[i]?.product_sale_price;
    } else {
      result.push({ ...resultArray[i], order_count: 1, order_amount: resultArray[i]?.product_sale_price, delivery_fee: (i == 0 ? remain : 0) })
    }
  }
  // 합계가 원하는 값에 도달하면 배열 반환
  return result;
}

const asdsadsad = async () => {
  try {
    let trxs = await readPool.query(`SELECT * FROM transactions WHERE brand_id IN (23, 24, 21) AND id <= 186863`);
    trxs = trxs[0];
    let products = await readPool.query(`SELECT * FROM products WHERE brand_id IN (23, 24, 21)`);
    products = products[0];
    for (var i = 0; i < trxs.length; i++) {
      let brand_products = products.filter(el => el?.brand_id == trxs[i]?.brand_id);
      let result_products = generateArrayWithSum(brand_products, trxs[i]?.amount)
      let insert_item_data = [];
      for (var j = 0; j < result_products.length; j++) {
        insert_item_data.push([
          trxs[i]?.id,
          parseInt(result_products[j]?.id),
          result_products[j]?.product_name,
          parseFloat(result_products[j]?.order_amount),
          parseInt(result_products[j]?.order_count),
          '[]',
          result_products[j]?.delivery_fee,
          0,
          0,
          0,
        ]);
      }
      if (insert_item_data.length > 0) {
        let insert_item_result = await writePool.query(
          `INSERT INTO transaction_orders (trans_id, product_id, order_name, order_amount, order_count, order_groups, delivery_fee, seller_id, seller_trx_fee, seller_trx_fee_type) VALUES ?`,
          [insert_item_data]
        );
      }
    }
  } catch (err) {
    console.log(err)
  }
}
//asdsadsad();
// 대사 스크립트(scripts/forspay-reconcile.mjs)가 '승인됐는데 우리만 결제대기'인 주문을 같은 대조 규칙으로 살린다.
export { settleForspayTransaction, 링크정기확인실행 };
export default payCtrl;