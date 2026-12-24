'use strict';
import { 손님주문 } from "../utils.js/public-order.js";
import { checkIsManagerUrl } from "../utils.js/function.js";
import { deleteQuery, getSelectQueryList, insertQuery, selectQuerySimple, updateQuery, hasColumn } from "../utils.js/query-util.js";
import { 묶음첫줄식, 묶음요약붙이기 } from "../utils.js/pay-group.js";
import { canWriteBrand, checkDns, checkLevel, isItemBrandIdSameDnsId, loadOwnedRow, lowLevelException, response, settingFiles, errText, 서버오류문구 } from "../utils.js/util.js";
import { 일괄판정, 택배사목록, 최대줄 } from "../utils.js/invoice-bulk.js";
import { logTrx, actorOf, listTrxLogs, 취소사유나누기, 취소사유바꾸기 } from "../utils.js/trx-log.js";
import { 실제취소시각식, 요청대기주문, 부분취소주문, 주문목록식, 부분취소정보붙이기, 취소요청닫기 } from "../utils.js/cancel.js";
import { 처리대기건수 } from "../utils.js/order-counts.js";
import 'dotenv/config';
import logger from "../utils.js/winston/index.js";
import { 대량조회허용, 대량조회기록, 대량조회문구 } from "../utils.js/bulk-guard.js";
import XLSX from 'xlsx';
import fs from 'fs';
import { readPool, writePool } from "../config/db-pool.js";
import { decRow, decRows, decListContent, blindIndex, encForSave, decField } from "../utils.js/pii.js";
import { PII_FIELD_TYPES } from "../utils.js/order-form.js";
import { orderPasswordCandidates, matchesOrderPassword } from "../utils.js/order-password.js";
const table_name = 'transactions';
// 결제창(카드·간편·휴대폰)만 열고 승인 안 난 '버려진 결제대기'를 고객 주문조회에서 숨긴다.
// 결제대기(trx_status 0) 중에서도 무통장(10)·상품권(11)·수기(1,3)·가상계좌 발급건은
// 정당한 입금/확인 대기라 반드시 남긴다 — 그래서 카드/간편/휴대폰 창 결제수단만 콕 집어 제외한다.
// (승인번호·가상계좌가 있으면 이미 진행된 것이라 예외로 남긴다. 관리자 목록에는 적용하지 않는다.)
const HIDE_ABANDONED_PENDING = ` AND NOT (${table_name}.trx_status=0 AND (${table_name}.appr_num IS NULL OR ${table_name}.appr_num='') AND (${table_name}.virtual_acct_num IS NULL OR ${table_name}.virtual_acct_num='') AND ${table_name}.trx_method IN (2,4,21,30,31,40,41)) `;

// 관리자 엑셀 내려받기의 「상태」 여러 개 고르기(가맹점 요청 2026-11-12).
// 열쇠마다 관리자 메뉴 하나와 같은 조건이다 — 메뉴에서 보던 것과 엑셀에 담기는 것이 달라지면 안 된다.
//   취소 원장 줄(is_cancel=1, 금액 음수)은 어느 열쇠에도 안 걸린다. 취소된 주문은 원주문 줄(cancelled)로 받는다 —
//   받는사람·주소가 원주문에 있고, 같은 취소가 두 줄로 들어가지 않는다.
const t_ = table_name;
const 정상줄 = ` ${t_}.is_cancel=0 AND ${t_}.is_cancel_trans=0 `;
export const 엑셀상태조건 = {
  waiting: `(${t_}.trx_status=0 AND ${정상줄} ${HIDE_ABANDONED_PENDING})`,   // 샵고 가맹점 「결제대기」(무통장·상품권 등 진짜 대기)
  0: `(${t_}.trx_status=0 AND ${정상줄})`,                                  // 그 밖 가맹점 「결제대기」(전부)
  1: `(${t_}.trx_status=1 AND ${정상줄})`,                                  // 취소요청 — 일부 상품만 요청한 주문(상태는 그대로)은 목록 조회가 id 목록으로 덧붙인다(요청대기주문)
  5: `(${t_}.trx_status=5 AND ${정상줄})`,
  10: `(${t_}.trx_status=10 AND ${정상줄})`,
  15: `(${t_}.trx_status=15 AND ${정상줄})`,
  20: `(${t_}.trx_status=20 AND ${정상줄})`,
  25: `(${t_}.trx_status=25 AND ${정상줄})`,
  cancelled: `(${t_}.is_cancel_trans=1 AND ${t_}.is_cancel=0)`,             // 취소완료(원주문 줄)
  failed: `((${t_}.trx_status=-1 OR (${t_}.trx_status=0 AND (${t_}.appr_num IS NULL OR ${t_}.appr_num='') AND (${t_}.virtual_acct_num IS NULL OR ${t_}.virtual_acct_num='') AND ${t_}.trx_method IN (2,4,21,30,31,40,41))) AND ${정상줄})`,
};
// '5,10,cancelled' → 아는 열쇠만, 겹침 없이. 값이 아예 없으면 null(이 기능을 안 쓰는 조회).
export const 엑셀상태읽기 = (v) => {
  if (v === undefined || v === null) return null;
  const 목록 = (Array.isArray(v) ? v : String(v).split(',')).map((s) => String(s).trim()).filter((s) => Object.prototype.hasOwnProperty.call(엑셀상태조건, s));
  return [...new Set(목록)];
};

// 이력 메모 내용 — 앞뒤 공백·제어문자를 걷고 500자까지(note 칸 크기).
const 메모정리 = (v) => (typeof v === 'string' ? v : '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, 500);
// 고칠 수 있는 메모인지 — 자기 몰 주문의 메모(kind=memo)이고, 쓴 사람 본인이거나 본사(50 이상). 아니면 응답을 보내고 null.
const 고칠메모 = async (req, res, decode_user) => {
    const { id, log_id } = req.params;
    if (!decode_user || decode_user?.level < 40) { lowLevelException(req, res); return null; }
    const target = await loadOwnedRow(readPool, table_name, id, decode_user);
    if (!target) { lowLevelException(req, res); return null; }
    const [[메모]] = await readPool.query(
        `SELECT id, actor_id FROM transaction_status_logs WHERE id=? AND trans_id=? AND kind='memo'`, [log_id, id]);
    if (!메모) { response(req, res, -100, "고칠 수 있는 메모가 아닙니다.", false); return null; }
    if (Number(메모.actor_id) !== Number(decode_user.id) && Number(decode_user.level) < 50) {
        response(req, res, -100, "본인이 쓴 메모만 고칠 수 있습니다.", false); return null;
    }
    return 메모;
};

// 주문 목록이 보는 범위 — 이 몰 주문, 영업자(15)는 자기 셀러들 것, 셀러몰 주소면 그 셀러 것, 셀러(10)는 자기 것.
//   관리자 메뉴 건수(menuCounts)도 이걸 쓴다. 메뉴 숫자와 그 메뉴를 열었을 때 나오는 줄 수가 같아야 한다.
const 주문범위 = (decode_user, decode_dns, type) => {
    let sql = ` ${table_name}.brand_id=? `;
    const params = [decode_dns?.id ?? 0];
    if (type != 'user' && decode_user?.level == 15) { //영업자 관리자
        sql += ` AND transactions.seller_id IN (SELECT id FROM users WHERE oper_id=?) `;
        params.push(decode_user?.id);
    }
    if (decode_dns?.seller_id > 0) {
        sql += ` AND transactions.seller_id=? `;
        params.push(decode_dns?.seller_id);
    } else if (decode_user?.level == 10 && type != 'user') {
        sql += ` AND transactions.seller_id=? `;
        params.push(decode_user?.id);
    }
    return { sql, params };
};

const transactionCtrl = {
    // 관리자 왼쪽 메뉴 「결제완료」「취소요청」 옆 건수(해담수산 요청 2026-11-23).
    //   그 상태에 남아 있는 주문 수다 — 다른 상태로 옮기면 줄어든다. 조건은 목록의 그 메뉴와 같다
    //   (기간·검색 없이 연 목록의 「전체 n건」 과 같은 수). 화면이 1분마다 부르므로 COUNT 두 번만 한다.
    //   세는 식은 utils.js/order-counts.js 한 곳 — 새 주문 알림톡의 건수도 같은 식을 쓴다(2026-12-15).
    menuCounts: async (req, res, next) => {
        try {
            const decode_user = checkLevel(req.cookies?.token, 10);
            const decode_dns = checkDns(req.cookies.dns);
            if (!decode_user || !decode_dns) return lowLevelException(req, res);
            const 건수 = await 처리대기건수(decode_dns?.id, 주문범위(decode_user, decode_dns));
            return response(req, res, 100, "success", 건수);
        } catch (err) {
            logger.error(errText(err));
            return response(req, res, -200, 서버오류문구(err), false);
        }
    },
    list: async (req, res, next) => {
        try {

            const decode_user = checkLevel(req.cookies?.token, 0, res);
            const decode_dns = checkDns(req.cookies.dns);

            const { trx_status, cancel_status, is_confirm, cancel_type, type } = req.query;
            if (!decode_user) {
                return lowLevelException(req, res);
            }
            let columns = [
                `${table_name}.*`,
                //`sellers.user_name AS seller_user_name`,
            ]
            let sql = `SELECT ${process.env.SELECT_COLUMN_SECRET} FROM ${table_name} `;

            //console.log(req.query)

            // 회원 아이디(user_name)로 주문검색하기 위해 users JOIN은 항상 포함(seller 모드 무관).
            sql += `LEFT JOIN users AS users ON ${table_name}.user_id=users.id `;
            if (decode_dns?.setting_obj?.is_use_seller == 1) {
                columns.push(`sellers.user_name AS seller_user_name`);
                columns.push(`sellers.dns AS seller_dns`);
                sql += `LEFT JOIN users AS sellers ON ${table_name}.seller_id=sellers.id `;
                columns.push(`users.unipass AS user_unipass`);
            }
            const 범위 = 주문범위(decode_user, decode_dns, type);
            sql += ` WHERE ${범위.sql} `;
            let params = [...범위.params];
            // 본인 주문만 보이도록 스코프.
            // 기존 조건은 `(type=='user' && ...) || !decode_user || type=='user'` 였는데
            // !decode_user 는 위 21행 early return 때문에 도달 불가라 사실상 `type=='user'` 하나였다.
            // 그런데 쇼핑몰 주문내역 화면 9개 중 8개가 type을 안 보내서,
            // 로그인한 일반 고객이 '브랜드의 모든 주문'을 복호화된 이름·연락처·주소까지 그대로 받고 있었다.
            // → 프론트가 무엇을 보내든 서버에서 고객 등급(level<10)은 항상 본인 것만 보도록 강제한다.
            //   판매자(10)·영업자(15)·관리자(40+)의 기존 동작은 그대로 둔다.
            const isCustomer = !(decode_user?.level >= 10);
            // 쇼핑몰 주문조회 화면(판매 중인 프레임은 type=user 를 보낸다, 2026-11-04).
            // 관리자 계정으로 열어도 그 화면은 '내 주문' 이다 — 예전엔 등급 40 이 열면 몰 전체 주문과
            // 실패 건까지 보여서, 포스페이 시험에서 '실패 건이 손님 내역에 보인다'고 읽혔다.
            const 손님화면 = type == 'user' || isCustomer;
            if (손님화면) {
                sql += ` AND user_id=? `;
                params.push(decode_user?.id ?? -1);
            }
            // 손님 화면에서는 '버려진 결제대기'(결제창만 열고 승인 안 난 카드/간편/휴대폰 결제)를 숨긴다.
            // 관리자 페이지(level>=10)는 정산·확인을 위해 전부 본다.
            if (손님화면) {
                sql += HIDE_ABANDONED_PENDING;
                // 「결제실패/미완료」(-1, cleanup-abandoned 가 정리한 건)도 손님에게는 주문이 아니다
                sql += ` AND ${table_name}.trx_status >= 0 `;
            }
            // kind — 관리자 「결제실패/미완료」·「결제대기」 나누기(가맹점 요청서 2026-09-11 ①).
            //   failed  : -1(정리된 건) + 아직 정리 전인 버려진 결제대기(카드/간편 창만 열고 승인 안 남)
            //   waiting : 결제대기 중 진짜 대기(무통장·상품권·수기·가상계좌 발급)
            //   settled : 샵고 가맹점 「전체」 — 결제가 된 주문 + 취소된 주문. 실패·미완료는 뺀다(포스페이 요청 2026-11-04 ④⑤)
            // trx_status 필터와 같이 오면 이쪽이 우선한다.
            const { kind } = req.query;
            // 엑셀 내려받기에서 상태를 여러 개 골랐으면(statuses) 그것만 본다 — 아래 kind·trx_status·cancel_status 는 건너뛴다.
            // 관리자 화면에서만. 손님 화면은 위의 본인 주문 조건 그대로다.
            const 엑셀상태 = 손님화면 ? null : 엑셀상태읽기(req.query.statuses);
            if (엑셀상태) {
                sql += 엑셀상태.length
                    ? ` AND (${(await Promise.all(엑셀상태.map(async (k) => {
                        // 「취소요청」에는 일부 상품만 요청한 주문도 넣는다 — 있을 때만 id 목록으로(없으면 예전 조건 그대로)
                        const 대기식 = String(k) === '1' ? 주문목록식(await 요청대기주문(decode_dns?.id), table_name) : null;
                        // 「결제실패/미완료」는 여러 곳 배송을 첫 주문 한 줄로 접는다(메뉴와 같은 조건)
                        if (String(k) === 'failed' && await hasColumn('transactions', 'pay_group')) return `(${엑셀상태조건[k]} AND ${묶음첫줄식(table_name)})`;
                        // 「취소완료」에는 일부만 취소된 주문도 넣는다 — 관리자 취소완료 탭과 같게(2026-11-21). 있을 때만 id 목록으로(큰 몰도 느려지지 않게)
                        const 부분식 = String(k) === 'cancelled' ? 주문목록식(await 부분취소주문(decode_dns?.id), table_name) : null;
                        if (부분식) return `(${엑셀상태조건[k]} OR ${부분식})`;
                        return 대기식 ? `((${table_name}.trx_status=1 OR ${대기식}) AND ${정상줄})` : 엑셀상태조건[k];
                    }))).join(' OR ')}) `
                    : ` AND 1=0 `; // 아는 상태가 하나도 없으면 아무것도 주지 않는다(조건이 빠져 전부 나가면 안 된다)
            } else if (kind === 'failed') {
                sql += ` AND (${table_name}.trx_status = -1 OR (${table_name}.trx_status=0 AND (${table_name}.appr_num IS NULL OR ${table_name}.appr_num='') AND (${table_name}.virtual_acct_num IS NULL OR ${table_name}.virtual_acct_num='') AND ${table_name}.trx_method IN (2,4,21,30,31,40,41))) `;
                // 여러 곳으로 배송 — 결제 한 번이 실패하면 배송지 수만큼 줄이 생긴다. 첫 주문 한 줄만 보이고 「몇 곳 · 합계」를 붙인다(2026-11-20).
                if (await hasColumn('transactions', 'pay_group')) sql += ` AND ${묶음첫줄식(table_name)} `;
            } else if (kind === 'settled') {
                sql += ` AND (${table_name}.trx_status >= 1 OR ${table_name}.is_cancel_trans = 1) `;
            } else if (kind === 'waiting') {
                sql += ` AND ${table_name}.trx_status = 0 ` + HIDE_ABANDONED_PENDING;
            } else if (trx_status) {
                sql += ` AND trx_status=? `;
                params.push(trx_status);
            }
            if (is_confirm && !엑셀상태) {
                // 고객의 '주문/배송조회' 목록. 취소 목록(cancel_status)과 구분하려는 필터다.
                //
                // 예전엔 `trx_status>=1` 이었는데 그러면 결제대기(0)가 통째로 빠진다.
                // 무통장입금(10)·상품권(11)·수기결제(1)는 입금/확인 전까지 trx_status 가 0 이므로,
                // 방금 주문한 고객이 자기 주문을 내역에서 아예 볼 수 없었다.
                // (같은 화면의 취소요청 버튼도 0 을 취소가능으로 보는데 그 행이 목록에 없어 죽은 분기였다)
                //
                // 의도대로 '취소 원장 행(is_cancel=1, 금액이 음수인 별도 행)'만 제외한다.
                // 취소된 원주문(is_cancel_trans=1)은 고객이 상태를 확인해야 하므로 남긴다.
                sql += ` AND is_cancel=0 `;
            }
            if (엑셀상태) {
                // 취소 구분까지 위 엑셀상태조건에 다 들어 있다
            } else if (kind === 'settled' || type == 'user') {
                // 취소된 원주문(is_cancel_trans=1)도 보여 준다. 취소 원장 행(is_cancel=1, 금액 음수)만 뺀다 —
                // 둘 다 넣으면 같은 취소가 두 줄로 보인다. 결제완료·배송중 탭은 아래 기본 조건 그대로라
                // 취소 건이 섞이지 않는다(발송 실수 방지).
                // 판매 중단 프레임은 type 을 안 보내므로 이 분기를 타지 않는다.
                sql += ` AND is_cancel=0 `;
            } else if (cancel_status) {
                if (cancel_status == 1) {
                    // ⚠ is_cancel_trans=0 이 빠지면 '취소요청' 탭에서 영영 안 사라진다.
                    // 취소를 실행해도 trx_status 는 1 그대로고 is_cancel 도 0 이라
                    // 이 조건에 계속 맞는다. 실제로 취소된 6건 중 4건이 여기 박혀 있었다.
                    // 일부 상품만 요청한 주문은 상태가 결제완료 그대로다(2026-11-20) — 처리 안 한 요청 기록으로도 잡는다.
                    //   EXISTS 를 OR 로 붙이면 큰 몰에서 인덱스를 못 탄다 — 요청 걸린 주문 id 를 먼저 찾아, 있을 때만 덧붙인다.
                    const 대기식 = 주문목록식(await 요청대기주문(decode_dns?.id), table_name);
                    sql += 대기식
                        ? ` AND (trx_status=1 OR ${대기식}) AND is_cancel=0 AND is_cancel_trans=0 `
                        : ` AND trx_status=1 AND is_cancel=0 AND is_cancel_trans=0 `;
                } else if (cancel_status == 2) {
                    // 취소완료 — 전체취소(취소 원장 줄) + 일부만 취소된 주문(원주문 줄, 2026-11-20 사장님: 취소완료 탭에 함께).
                    //   cancel_kind: full(전체취소만) / partial(부분취소만) / 없음(둘 다). 부분취소 주문은 살아 있어 남은 상품을 더 취소할 수 있다.
                    //   부분취소 주문 id 를 먼저 찾는다(작은 테이블) — 없는 몰은 예전 조건(is_cancel=1) 그대로라 느려지지 않는다.
                    const 부분식 = 주문목록식(await 부분취소주문(decode_dns?.id), table_name);
                    const 취소구분 = req.query?.cancel_kind;
                    sql += 취소구분 === 'full' ? ` AND is_cancel=1 `
                        : 취소구분 === 'partial' ? (부분식 ? ` AND ${부분식} ` : ` AND 1=0 `)
                        : (부분식 ? ` AND (is_cancel=1 OR ${부분식}) ` : ` AND is_cancel=1 `);
                } else if (cancel_status == 5) {
                    // 고객 '반품/환불조회' — 취소요청(trx_status=1) + 취소완료(is_cancel/is_cancel_trans) 전부.
                    // 프론트(shop demo-4·5·9 history.js)가 예전부터 5를 보내왔는데 여기 분기가 없었다.
                    // if(cancel_status)가 참이라 아래 else의 기본 필터도 건너뛰어, 결과적으로
                    // 필터가 통째로 사라져 '주문/배송조회'와 똑같이 전체 주문이 나오고 있었다.
                    // ⚠ is_cancel=0 을 함께 걸어야 한다.
                    // 취소가 확정되면 원주문(is_cancel_trans=1)과 취소 원장 행(is_cancel=1)이
                    // 둘 다 생긴다. 조건에 둘 다 넣으면 손님에게 **같은 취소가 두 줄로** 보인다.
                    // 손님에게 뜻이 있는 것은 원주문 쪽이다(금액이 양수고 주문 정보가 그대로 있다).
                    // 일부만 취소된 주문도 손님 반품/환불 조회에 보인다(2026-11-20)
                    const 덧붙임 = 주문목록식([...(await 요청대기주문(decode_dns?.id)), ...(await 부분취소주문(decode_dns?.id))], table_name);
                    sql += ` AND (trx_status=1 OR is_cancel_trans=1${덧붙임 ? ` OR ${덧붙임}` : ''}) AND is_cancel=0 `;
                } else if (cancel_status == 0) {
                    sql += ` AND is_cancel=0 AND is_cancel_trans=0 `;
                } else {
                    // 알 수 없는 값이 와도 필터가 사라지지 않게 기본값으로 되돌린다.
                    sql += ` AND is_cancel=0 AND is_cancel_trans=0 `;
                }
            } else {
                sql += ` AND is_cancel=0 AND is_cancel_trans=0 `;
            }
            if (cancel_type) {
                sql += ` AND cancel_type=? `;
                params.push(cancel_type);
            }

            //console.log(sql)

            // 「취소완료」 목록의 기간 검색은 실제 취소 시각으로 한다. 반영(created_at)은 실제 취소보다 늦으므로
            // 시작일은 created_at 으로도 걸어 인덱스를 태운다. 종료일은 걸면 늦게 반영된 건이 빠진다.
            const 취소완료목록 = cancel_status == 2 && !손님화면 && !엑셀상태;
            let 조회조건 = req.query;
            if (취소완료목록) {
                const { s_dt: 시작일, e_dt: 종료일 } = req.query;
                if (시작일) {
                    sql += ` AND ${table_name}.created_at >= ? AND ${실제취소시각식(table_name)} >= ? `;
                    params.push(`${시작일} 00:00:00`, `${시작일} 00:00:00`);
                }
                if (종료일) {
                    sql += ` AND ${실제취소시각식(table_name)} <= ? `;
                    params.push(`${종료일} 23:59:59`);
                }
                조회조건 = { ...req.query, s_dt: undefined, e_dt: undefined };
            }
            // 관리자 화면 조회는 계정별 하루 행 수 한도가 있다(utils.js/bulk-guard.js — 2026-12-03 주문 66만 건 반출).
            if (!손님화면 && !(await 대량조회허용(decode_user, 'transactions'))) {
                return response(req, res, -100, 대량조회문구, false);
            }
            let data = await getSelectQueryList(sql, columns, 조회조건, [], params);
            if (!손님화면) await 대량조회기록(decode_user, 'transactions', data?.content?.length);
            // 관리자 목록·엑셀의 「취소시간」. 시각은 취소 원장 행에 있어서 원주문 행은 원장에서 찾아 붙인다. 실패해도 목록은 뜨게 한다.
            if (!손님화면 && data?.content?.length > 0) {
                try {
                    const 취소된원주문 = data.content.filter((trx) => Number(trx.is_cancel_trans) === 1 && Number(trx.is_cancel) !== 1).map((trx) => trx.id);
                    const 취소된원장 = data.content.filter((trx) => Number(trx.is_cancel) === 1).map((trx) => trx.id);
                    if (취소된원주문.length + 취소된원장.length > 0) {
                        const [원장] = await readPool.query(
                            `SELECT id, transaction_id, ${실제취소시각식()} AS 취소시각 FROM transactions WHERE is_cancel=1 AND (transaction_id IN (?) OR id IN (?))`,
                            [취소된원주문.length ? 취소된원주문 : [0], 취소된원장.length ? 취소된원장 : [0]]);
                        const 원주문별 = Object.fromEntries(원장.map((r) => [r.transaction_id, r.취소시각]));
                        const 원장별 = Object.fromEntries(원장.map((r) => [r.id, r.취소시각]));
                        for (const trx of data.content) {
                            trx.cancelled_at = (Number(trx.is_cancel) === 1 ? 원장별[trx.id] : 원주문별[trx.id]) ?? null;
                        }
                    }
                } catch (e) {
                    console.error('취소 시각 조회 실패(무시하고 진행):', e?.sqlMessage || e?.message || e);
                }
            }
            // 「결제실패/미완료」 목록에는 결제창이 알려 준 사유를 붙인다(포스페이 요청 2026-11-04 ④). 실패해도 목록은 뜨게 한다.
            // 엑셀 창에서 「결제실패/미완료」를 넣어 받을 때도 같다.
            if ((kind === 'failed' || 엑셀상태?.includes('failed')) && !손님화면 && data?.content?.length > 0) {
                try {
                    const [사유줄] = await readPool.query(
                        `SELECT trans_id, note FROM transaction_status_logs WHERE kind='pay_fail' AND trans_id IN (?) ORDER BY id ASC`,
                        [data.content.map((trx) => trx.id)]);
                    const 사유 = Object.fromEntries(사유줄.map((r) => [r.trans_id, r.note]));
                    for (const trx of data.content) trx.fail_reason = 사유[trx.id] ?? null;
                } catch (e) {
                    console.error('결제 실패 사유 조회 실패(무시하고 진행):', e?.sqlMessage || e?.message || e);
                }
            }
            let trx_ids = data?.content.map(trx => {
                return trx?.is_cancel == 1 ? (trx?.transaction_id ?? 0) : trx?.id
            })

            if (trx_ids?.length > 0) {
                let transaction_orders_column = [
                    `transaction_orders.*`,
                    `products.product_img`,
                    `products.product_code`,
                    `products.product_name`,
                    `products.lang_obj`,
                    `sellers.user_name AS seller_user_name`,
                ]
                let order_sql = `SELECT ${transaction_orders_column.join()} FROM transaction_orders `
                order_sql += ` LEFT JOIN products ON transaction_orders.product_id=products.id `
                order_sql += ` LEFT JOIN users AS sellers ON transaction_orders.seller_id=sellers.id `
                let trx_placeholders = trx_ids.map(() => '?').join(',');
                order_sql += ` WHERE transaction_orders.trans_id IN (${trx_placeholders}) `;
                order_sql += ` ORDER BY transaction_orders.id DESC `
                let order_data = await readPool.query(order_sql, trx_ids);

                order_data = order_data[0];

                for (var i = 0; i < order_data.length; i++) {
                    order_data[i].groups = JSON.parse(order_data[i]?.order_groups ?? "[]");
                    order_data[i].lang_obj = JSON.parse(order_data[i]?.lang_obj ?? "{}");
                    delete order_data[i].order_groups
                }
                let transactions_order_obj = {};
                let transactions_id_obj = {};
                for (var i = 0; i < data?.content.length; i++) {
                    transactions_id_obj[data?.content[i]?.id] = i;
                    transactions_order_obj[data?.content[i]?.id] = [];
                    transactions_order_obj[data?.content[i]?.transaction_id] = [];
                }

                for (var i = 0; i < order_data.length; i++) {
                    transactions_order_obj[order_data[i]?.trans_id].push(order_data[i]);
                }

                for (var i = 0; i < data?.content.length; i++) {
                    data.content[i].orders = transactions_order_obj[data?.content[i]?.is_cancel == 1 ? data?.content[i]?.transaction_id : data?.content[i]?.id];
                }
                // 부분취소로 돌려준 금액·처리 안 한 취소요청(2026-11-20) — 목록 금액 칸 「환불·남은 금액」, 상품 줄 「취소요청」 표시, 엑셀.
                //   주문 줄 수량은 그대로라(cancel_count 만 늘어난다) 목록만 보고 포장하면 취소한 상품까지 나갔다.
                await 부분취소정보붙이기(data.content);
                // 결제실패/미완료에서 접힌 여러 곳 배송에 「몇 곳 · 합계」를 붙인다
                if (kind === 'failed' || 엑셀상태?.includes('failed')) await 묶음요약붙이기(data.content.filter((r) => Number(r?.trx_status) <= 0));

                // 주문서 추가 입력항목(행사일·행사장소 등). 서식이 걸린 가맹점 주문에만 값이 있다.
                // 전화·주소 유형은 암호화돼 있어 여기서 되돌린다.
                //
                // ⚠ 실패해도 주문 목록 자체는 뜨게 한다 — 마이그레이션 전에 코드가 먼저 배포되면
                //   테이블이 없어 여기서 터지고, 그러면 관리자가 주문을 아예 못 본다.
                const form_obj = {};
                try {
                    const form_rows = await readPool.query(
                        `SELECT * FROM transaction_order_forms WHERE trans_id IN (${trx_placeholders}) ORDER BY sort ASC, id ASC`,
                        trx_ids
                    );
                    for (const r of form_rows[0]) {
                        if (!form_obj[r.trans_id]) form_obj[r.trans_id] = [];
                        form_obj[r.trans_id].push({
                            ...r,
                            value: PII_FIELD_TYPES.includes(r.field_type) ? decField(r.value) : r.value,
                        });
                    }
                } catch (e) {
                    console.error('order_form 값 조회 실패(무시하고 진행):', e?.sqlMessage || e?.message || e);
                }
                for (var i = 0; i < data?.content.length; i++) {
                    data.content[i].order_forms = form_obj[data?.content[i]?.id] ?? [];
                }
            }
            //console.log(data)
            decListContent('transactions', data); // 읽기 복호화(주문자명·전화·주소)
            if (손님화면) 손님주문(data?.content); // 결제사 키는 관리자 취소에만 쓴다
            return response(req, res, 100, "success", data);
        } catch (err) {
            console.log(err)
            logger.error(errText(err))
            return response(req, res, -200, 서버오류문구(err), false)
        } finally {

        }
    },
    get: async (req, res, next) => {
        try {

            const decode_user = checkLevel(req.cookies.token, 0, res);
            const decode_dns = checkDns(req.cookies.dns);
            const { id, } = req.params;
            const { ord_num, password, buyer_phone } = req.query;
            const brandId = decode_dns?.id ?? 0;

            // 라인아이템(orders[]) 첨부 헬퍼
            const attachOrders = async (row) => {
                if (!row) return row;
                let od = await readPool.query(`SELECT * FROM transaction_orders WHERE trans_id=? ORDER BY id DESC`, [row?.id ?? 0]);
                od = od[0];
                for (var i = 0; i < od.length; i++) {
                    // 주문 줄의 옵션 스냅샷 칸은 order_groups 다. 예전엔 없는 칸(groups)을 읽어 늘 빈 배열이라
                    //   비회원 조회 화면이 추가상품 줄을 알아보지 못했다(2026-11-20).
                    try { od[i].groups = JSON.parse(od[i]?.order_groups ?? od[i]?.groups ?? "[]"); } catch (e) { od[i].groups = []; }
                    delete od[i].order_groups;
                }
                row.orders = od;
                return row;
            };

            // 비회원 조회: 전화번호 + 주문비밀번호 → 현재 브랜드로 스코프, 여러 건 배열 반환.
            // 전화번호는 형식차(하이픈/공백/점) 흡수 위해 숫자만 비교.
            if (buyer_phone) {
                if (!password) {
                    return response(req, res, -100, "주문 비밀번호를 입력해 주세요.", [])
                }
                const phoneDigits = String(buyer_phone).replace(/[^0-9]/g, '');
                // 비밀번호는 해시로 저장된다(order-password.js). 이 기능 이전 주문은 평문이라
                // 두 형태를 모두 후보로 넣어 기존 주문 조회가 깨지지 않게 한다.
                const pwCandidates = orderPasswordCandidates(password);
                const pwPlaceholders = pwCandidates.map(() => '?').join(',');
                // 비회원 주문조회는 항상 고객 관점 — '버려진 결제대기'(결제창만 열고 승인 안 난 건)를 숨긴다.
                // 「결제실패/미완료」(-1)도 숨긴다 — 회원 목록(위 list)과 같은 규칙(2026-10-19 오픈 전 점검).
                // 또한 '취소 원장 행(is_cancel=1, 금액 음수인 별도 행)'도 제외한다 — 안 그러면 취소된 주문이
                // 원주문(취소완료)+원장행 2줄로 중복돼 보인다. 취소된 원주문(is_cancel_trans=1)은 남긴다.
                let list = await readPool.query(
                    `SELECT * FROM ${table_name}
                     WHERE (REPLACE(REPLACE(REPLACE(buyer_phone,'-',''),' ',''),'.','') = ? OR buyer_phone_idx = ?)
                       AND password IN (${pwPlaceholders}) AND brand_id=? AND is_cancel=0 ${HIDE_ABANDONED_PENDING} AND trx_status >= 0 ORDER BY id DESC LIMIT 50`,
                    [phoneDigits, blindIndex(buyer_phone), ...pwCandidates, brandId]
                );
                list = list[0];
                for (const row of list) {
                    await attachOrders(row);
                }
                await 부분취소정보붙이기(list);
                decRows('transactions', list); // 읽기 복호화
                return response(req, res, 100, "success", 손님주문(list)) // 배열
            }

            // ⚠ 여기부터는 '주문 한 건'을 직접 지목해 가져오는 경로다.
            //   기존엔 인증·브랜드 스코프·소유자 확인이 하나도 없어서
            //   GET /api/transactions/1,2,3... 로 순번만 훑으면 브랜드 구분 없이 모든 주문의
            //   복호화된 이름·연락처·주소·품목을 누구나 받아갈 수 있었다(decRow 로 복호화까지 됨).
            //   → 모든 경로에 brand_id 스코프를 걸고, 아래 세 가지 중 하나를 만족할 때만 반환한다.
            //     (a) 주문번호 + 주문비밀번호가 맞는 비회원 조회
            //     (b) 본인(user_id) 주문
            //     (c) 그 브랜드의 운영자(level>=10)
            let sql;
            let queryParams;
            if (ord_num) {
                if (!password) {
                    return response(req, res, -100, "주문 비밀번호를 입력해 주세요.", {})
                }
                // 위와 같은 이유로 해시/평문 두 형태를 후보로 둔다.
                const pwCandidates2 = orderPasswordCandidates(password);
                const pwPlaceholders2 = pwCandidates2.map(() => '?').join(',');
                // is_cancel=0 으로 원주문만 집는다 — 취소된 주문은 원장행(is_cancel=1)이 하나 더 있어
                // 이게 없으면 [0][0] 이 음수·품목없는 원장행을 집어 잘못 보여줄 수 있다.
                sql = `SELECT * FROM ${table_name} WHERE ord_num=? AND password IN (${pwPlaceholders2}) AND brand_id=? AND is_cancel=0`;
                queryParams = [ord_num, ...pwCandidates2, brandId];
            } else {
                if (!id) {
                    return response(req, res, -100, "존재하지 않는 주문입니다.", false)
                }
                sql = `SELECT * FROM ${table_name} WHERE id=? AND brand_id=?`;
                queryParams = [id, brandId];
            }
            let data = await readPool.query(sql, queryParams)
            data = data[0][0];
            if (!data) {
                return response(req, res, -100, "존재하지 않는 주문번호 입니다.", {})
            }
            // id 로 직접 지목한 경우엔 소유자이거나 운영자여야 한다.
            // (ord_num 경로는 주문비밀번호 일치로 이미 본인 확인이 끝났다)
            if (!ord_num) {
                const isStaff = decode_user?.level >= 10;
                const isOwner = decode_user?.id && data?.user_id && data.user_id == decode_user.id;
                if (!isStaff && !isOwner) {
                    return lowLevelException(req, res);
                }
                // 2026-12-24: 셀러(10)·영업자(15)는 주문 목록과 같은 범위의 주문만 단건으로도 본다.
                //   예전엔 레벨 10 이상이면 번호만 바꿔 그 몰 모든 주문의 이름·전화·주소(복호화)를 받았다.
                if (isStaff && !isOwner && Number(decode_user?.level) < 40) {
                    const 범위 = 주문범위(decode_user, decode_dns);
                    const [[보임]] = await readPool.query(
                        `SELECT 1 AS ok FROM ${table_name} WHERE ${table_name}.id=? AND ${범위.sql} LIMIT 1`, [data.id, ...범위.params]);
                    if (!보임) return lowLevelException(req, res);
                }
            }
            await attachOrders(data);
            await 부분취소정보붙이기([data]);

            decRow('transactions', data); // 읽기 복호화
            if (!(Number(decode_user?.level) >= 10)) 손님주문(data);
            return response(req, res, 100, "success", data)
        } catch (err) {
            console.log(err)
            logger.error(errText(err))
            return response(req, res, -200, 서버오류문구(err), false)
        } finally {

        }
    },
    create: async (req, res, next) => {
        try {

            const decode_user = checkLevel(req.cookies.token, 0, res);
            const decode_dns = checkDns(req.cookies.dns);
            const {
            } = req.body;
            let files = settingFiles(req.files);
            let obj = {
                brand_id, name, note, price, category_id
            };

            obj = { ...obj, ...files };

            //console.log(11)

            let result = await insertQuery(`${table_name}`, obj);

            return response(req, res, 100, "success", {})
        } catch (err) {
            console.log(err)
            logger.error(errText(err))
            return response(req, res, -200, 서버오류문구(err), false)
        } finally {

        }
    },
    noti: async (req, res, next) => {
        try {

            //const decode_user = checkLevel(req.cookies.token, 0, res);
            //const decode_dns = checkDns(req.cookies.dns);

            //console.log(req)

            return res.status(200).send("SUCCESS");
        } catch (err) {
            console.log(err)
            logger.error(errText(err))
            return res.status(200).send("FAIL");
        } finally {

        }
    },
    update: async (req, res, next) => {
        try {

            const decode_user = checkLevel(req.cookies.token, 0, res);
            const decode_dns = checkDns(req.cookies.dns);
            // 주문 수정은 관리자 전용이다(프론트 호출부는 pages/manager/orders/** 뿐).
            // 검사가 없어서 무인증으로 남의 주문 금액·상태·승인번호를 바꿀 수 있었다.
            // (고객의 취소요청은 cancelRequest 가 따로 처리하며 본인·브랜드 검증이 들어 있다)
            // 2026-09-11 가맹점 요청 → 사장님 결정: 거래 수정·삭제는 마스터(본사, level 50) 계정만.
            // 가맹점 관리자(40)는 상태 변경·송장·취소만 한다.
            if (!decode_user || decode_user?.level < 50) {
                return lowLevelException(req, res);
            }
            const {
                id,
                trx_dt,
                trx_tm,
                appr_num,
                buyer_name,
                buyer_phone,
                //check_img
            } = req.body;
            // 레벨40 검사만으로는 '어느 가맹점의 관리자인지'가 걸러지지 않는다.
            // updateQuery 는 WHERE id=? 만 걸어 브랜드 스코프가 없어서
            // A 가맹점 관리자가 id 만 바꿔 B 가맹점 주문의 금액·승인번호·주문자정보를 고칠 수 있었다.
            // (레벨50 마스터는 canWriteBrand 에서 전 브랜드 허용)
            const target = await loadOwnedRow(readPool, table_name, id, decode_user);
            if (!target) return lowLevelException(req, res);
            let files = settingFiles(req.files);
            let obj = {
                trx_dt,
                trx_tm,
                appr_num,
                buyer_name,
                buyer_phone,
                //check_img
            };
            obj = { ...obj, ...files };
            obj = encForSave('transactions', obj); // 주문자명·전화 암호화 + blind-index(어드민 수정)

            let result = await updateQuery(`${table_name}`, obj, id);

            return response(req, res, 100, "success", {})
        } catch (err) {
            console.log(err)
            logger.error(errText(err))
            return response(req, res, -200, 서버오류문구(err), false)
        } finally {

        }
    },
    // 주문 한 건의 상태 변경 이력(가맹점 요청서 2026-09-11 「결제 상태변경 히스토리」).
    logs: async (req, res, next) => {
        try {
            const decode_user = checkLevel(req.cookies.token, 0, res);
            const { id } = req.params;
            if (!decode_user || decode_user?.level < 10) return lowLevelException(req, res);
            // 남의 브랜드 주문 이력을 볼 수 없다(remove 와 같은 소유 검증).
            const target = await loadOwnedRow(readPool, table_name, id, decode_user);
            if (!target) return lowLevelException(req, res);
            // 메모(kind=memo)만 고칠 수 있다 — 쓴 사람 본인 또는 본사(50 이상). 자동 기록은 아무도 못 고친다(2026-11-06 결정).
            const logs = (await listTrxLogs(id)).map((r) => ({
                ...r,
                can_edit: r.kind === 'memo' && (Number(r.actor_id) === Number(decode_user.id) || Number(decode_user.level) >= 50),
                // 취소 사유는 그 몰 관리자(40 이상)가 고친다 — 금액·수량은 그대로, 고친 일은 「사유 수정」 줄로 따로 남는다
                ...(r.kind === 'cancel' ? { cancel_reason: 취소사유나누기(r.note).사유, can_edit_reason: Number(decode_user.level) >= 40 } : {}),
            }));
            return response(req, res, 100, "success", { logs, current_status: target?.trx_status });
        } catch (err) {
            console.log(err)
            logger.error(errText(err))
            return response(req, res, -200, 서버오류문구(err), false)
        }
    },
    remove: async (req, res, next) => {
        try {

            const decode_user = checkLevel(req.cookies.token, 0, res);
            const decode_dns = checkDns(req.cookies.dns);
            const { id } = req.params;
            // 검사 없이 삭제로 직행했다 — id 만 알면 남의 주문이 지워졌다.
            // 2026-09-11 가맹점 요청 → 사장님 결정: 거래 삭제는 마스터(본사, level 50) 계정만.
            if (!decode_user || decode_user?.level < 50) {
                return lowLevelException(req, res);
            }
            // deleteQuery 도 WHERE id=? 만 걸어 브랜드 스코프가 없다 —
            // 다른 가맹점 주문을 지울 수 있어 소유 검증을 먼저 한다.
            const target = await loadOwnedRow(readPool, table_name, id, decode_user);
            if (!target) return lowLevelException(req, res);
            let result = await deleteQuery(`${table_name}`, {
                id
            })
            return response(req, res, 100, "success", {})
        } catch (err) {
            console.log(err)
            logger.error(errText(err))
            return response(req, res, -200, 서버오류문구(err), false)
        } finally {

        }
    },
    // 이력 메모 — 가맹점이 이력에 직접 남기는 글(가맹점 요청 2026-11-06: "이력에서 추가·수정").
    // 자동 기록(상태 변경·승인·취소·송장)은 그대로 두고 메모만 추가·수정·삭제한다. 분쟁 때 이력을 믿을 수 있어야 해서다.
    //   추가: 관리자(40 이상)·자기 몰 주문 / 수정·삭제: 그 메모를 쓴 본인 또는 본사(50 이상)
    addLogMemo: async (req, res, next) => {
        try {
            const decode_user = checkLevel(req.cookies.token, 0, res);
            const { id } = req.params;
            if (!decode_user || decode_user?.level < 40) return lowLevelException(req, res);
            const target = await loadOwnedRow(readPool, table_name, id, decode_user);
            if (!target) return lowLevelException(req, res);
            const note = 메모정리(req.body?.note);
            if (!note) return response(req, res, -100, "메모 내용을 입력해 주세요.", false);
            const ok = await logTrx({ trans_id: id, brand_id: target.brand_id, kind: 'memo', actor: actorOf(decode_user, 'admin'), note });
            if (!ok) return response(req, res, -200, "메모를 저장하지 못했습니다.", false);
            return response(req, res, 100, "success", {})
        } catch (err) {
            logger.error(errText(err))
            return response(req, res, -200, 서버오류문구(err), false)
        }
    },
    updateLogMemo: async (req, res, next) => {
        try {
            const decode_user = checkLevel(req.cookies.token, 0, res);
            const 메모 = await 고칠메모(req, res, decode_user);
            if (!메모) return;
            const note = 메모정리(req.body?.note);
            if (!note) return response(req, res, -100, "메모 내용을 입력해 주세요.", false);
            try {
                await writePool.query(`UPDATE transaction_status_logs SET note=?, edited_at=NOW() WHERE id=? AND kind='memo'`, [note, 메모.id]);
            } catch (e) {
                // 마이그레이션 전(edited_at 없음) — 내용만 고친다
                if (e?.code !== 'ER_BAD_FIELD_ERROR') throw e;
                await writePool.query(`UPDATE transaction_status_logs SET note=? WHERE id=? AND kind='memo'`, [note, 메모.id]);
            }
            return response(req, res, 100, "success", {})
        } catch (err) {
            logger.error(errText(err))
            return response(req, res, -200, 서버오류문구(err), false)
        }
    },
    deleteLogMemo: async (req, res, next) => {
        try {
            const decode_user = checkLevel(req.cookies.token, 0, res);
            const 메모 = await 고칠메모(req, res, decode_user);
            if (!메모) return;
            await writePool.query(`DELETE FROM transaction_status_logs WHERE id=? AND kind='memo'`, [메모.id]);
            return response(req, res, 100, "success", {})
        } catch (err) {
            logger.error(errText(err))
            return response(req, res, -200, 서버오류문구(err), false)
        }
    },
    // 취소 사유 고치기(가맹점 요청 2026-11-06 "취소 시 적은 사유를 고칠 수 있어야"). 취소 이력 줄의 사유 부분만 바꾸고,
    // 누가 무엇을 무엇으로 고쳤는지 「사유 수정」 줄을 따로 남긴다. 금액·수량·일시·처리자는 그대로다.
    updateCancelReason: async (req, res, next) => {
        try {
            const decode_user = checkLevel(req.cookies.token, 0, res);
            const { id, log_id } = req.params;
            if (!decode_user || decode_user?.level < 40) return lowLevelException(req, res);
            const target = await loadOwnedRow(readPool, table_name, id, decode_user);
            if (!target) return lowLevelException(req, res);
            const [[줄]] = await readPool.query(
                `SELECT id, note FROM transaction_status_logs WHERE id=? AND trans_id=? AND kind='cancel'`, [log_id, id]);
            if (!줄) return response(req, res, -100, "사유를 고칠 수 있는 취소 기록이 아닙니다.", false);
            const 새 = 메모정리(req.body?.reason).replace(/\s*\n\s*/g, ' ').slice(0, 200);
            const 옛 = 취소사유나누기(줄.note).사유;
            if (옛 === 새) return response(req, res, 100, "success", {});
            const 새note = 취소사유바꾸기(줄.note, 새).slice(0, 500);
            try {
                await writePool.query(`UPDATE transaction_status_logs SET note=?, edited_at=NOW() WHERE id=? AND kind='cancel'`, [새note, 줄.id]);
            } catch (e) {
                if (e?.code !== 'ER_BAD_FIELD_ERROR') throw e; // 마이그레이션 전(edited_at 없음)
                await writePool.query(`UPDATE transaction_status_logs SET note=? WHERE id=? AND kind='cancel'`, [새note, 줄.id]);
            }
            // 취소 원장(transaction_cancels)의 사유도 맞춘다 — 같은 주문에서 옛 사유가 같은 가장 최근 줄(이력 note 는 120자로 잘려 있다)
            if (옛) {
                try {
                    await writePool.query(`UPDATE transaction_cancels SET reason=? WHERE trans_id=? AND LEFT(IFNULL(reason,''),120)=? ORDER BY id DESC LIMIT 1`, [새 || null, id, 옛]);
                } catch (e) { logger.error(`[취소 사유] 원장 반영 실패 trans_id=${id}: ${e?.sqlMessage || e?.message || e}`); }
            }
            await logTrx({ trans_id: id, brand_id: target.brand_id, kind: 'reason_edit', actor: actorOf(decode_user, 'admin'),
                note: !옛 ? `취소 사유 입력: ${새}` : !새 ? `취소 사유 삭제 (이전: ${옛})` : `취소 사유 수정: ${옛} → ${새}` });
            return response(req, res, 100, "success", {})
        } catch (err) {
            logger.error(errText(err))
            return response(req, res, -200, 서버오류문구(err), false)
        }
    },
    changeInvoice: async (req, res, next) => {
        try {

            const decode_user = checkLevel(req.cookies.token, 0, res);
            const decode_dns = checkDns(req.cookies.dns);
            const { id } = req.params;
            const { invoice_num } = req.body;
            // 송장번호 변경도 관리자 전용이다. 검사가 없어 아무나 남의 주문 송장을 바꿀 수 있었다.
            if (!decode_user || decode_user?.level < 40) {
                return lowLevelException(req, res);
            }
            // 송장변경도 id 만으로 동작해 다른 가맹점 주문의 송장번호를 덮어쓸 수 있었다.
            const target = await loadOwnedRow(readPool, table_name, id, decode_user);
            if (!target) return lowLevelException(req, res);
            const [[이전]] = await readPool.query(`SELECT invoice_num, trx_status FROM ${table_name} WHERE id=?`, [id]);
            let result = await updateQuery(`${table_name}`, {
                invoice_num
            }, id)
            // 송장 변경도 이력에 남긴다(가맹점 요청 2026-11-06) — 같은 값으로 다시 저장한 것은 남기지 않는다.
            const 전 = String(이전?.invoice_num ?? '').trim();
            const 후 = String(invoice_num ?? '').trim();
            if (전 !== 후) {
                await logTrx({ trans_id: id, brand_id: target.brand_id, kind: 'invoice', from_status: null, to_status: null,
                    actor: actorOf(decode_user, 'admin'),
                    note: !전 ? `송장 입력: ${후}` : !후 ? `송장 삭제 (이전: ${전})` : `송장 변경: ${전} → ${후}` });
            }
            return response(req, res, 100, "success", {})
        } catch (err) {
            console.log(err)
            logger.error(errText(err))
            return response(req, res, -200, 서버오류문구(err), false)
        } finally {

        }
    },
    // 송장 엑셀 일괄 등록(가맹점 요청 2026-11-12). 판정 규칙은 utils.js/invoice-bulk.js.
    //   body: { rows: [{ row, ord_num, invoice, courier }], apply }
    //   apply 가 아니면 미리 확인만 한다(아무것도 저장하지 않는다). apply 면 같은 판정을 지금 값으로 다시 하고 등록·변경 줄만 저장한다.
    //   권한은 한 건씩 저장(changeInvoice)과 같다 — 관리자(40 이상), 자기 몰 주문만(최상위 관리자는 어느 몰이든).
    invoiceBulk: async (req, res, next) => {
        try {
            const decode_user = checkLevel(req.cookies.token, 40, res);
            const decode_dns = checkDns(req.cookies.dns);
            if (!decode_user) return lowLevelException(req, res);
            const brand_id = Number(decode_dns?.id) || 0;
            if (!(brand_id > 0) || !canWriteBrand(decode_user, brand_id)) return lowLevelException(req, res);
            const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
            if (!rows.length) return response(req, res, -100, '올린 파일에서 주문을 찾지 못했습니다. 「주문번호」와 「송장번호」 칸이 있는지 확인해 주세요.', false);
            if (rows.length > 최대줄) return response(req, res, -100, '한 번에 1,000줄까지 올릴 수 있습니다. 나눠서 올려 주세요.', false);
            const 저장 = req.body?.apply === true || req.body?.apply === 1 || req.body?.apply === '1';

            const [[브랜드]] = await readPool.query(`SELECT setting_obj FROM brands WHERE id=?`, [brand_id]);
            let 기본택배사 = '';
            try { 기본택배사 = JSON.parse(브랜드?.setting_obj ?? '{}')?.default_courier ?? ''; } catch (e) { 기본택배사 = ''; }
            if (!택배사목록.includes(기본택배사)) 기본택배사 = '';

            const 번호들 = [...new Set(rows.map((r) => String(r?.ord_num ?? '').trim()).filter(Boolean))];
            let 찾은것 = [];
            if (번호들.length) {
                // 취소 원장 줄(is_cancel=1)은 원주문을 복사한 것이라 주문번호가 같다 — 원주문만 본다.
                let sql = `SELECT id, ord_num, invoice_num, trx_status, is_cancel_trans FROM ${table_name}
                            WHERE brand_id=? AND is_cancel=0 AND is_delete=0 AND ord_num IN (?)`;
                const params = [brand_id, 번호들];
                if (Number(decode_dns?.seller_id) > 0) { sql += ` AND seller_id=? `; params.push(decode_dns.seller_id); }
                [찾은것] = await readPool.query(sql, params);
            }
            const 판정 = 일괄판정(rows, new Map(찾은것.map((r) => [String(r.ord_num), r])), 기본택배사);

            if (저장) {
                const actor = actorOf(decode_user, 'admin');
                let 저장됨 = 0;
                for (const x of 판정.결과) {
                    if (!(x.결과 === '등록' || x.결과 === '변경') || !x.id) continue;
                    const [r] = await writePool.query(`UPDATE ${table_name} SET invoice_num=? WHERE id=? AND brand_id=?`, [x.새값, x.id, brand_id]);
                    if (!r?.affectedRows) continue;
                    저장됨++;
                    await logTrx({ trans_id: x.id, brand_id, kind: 'invoice', actor,
                        note: x.이전 ? `송장 변경(엑셀): ${x.이전} → ${x.새값}` : `송장 입력(엑셀): ${x.새값}` });
                }
                판정.요약.저장됨 = 저장됨;
            }
            // id 는 화면에 줄 필요가 없다
            const 결과 = 판정.결과.map(({ id, ...x }) => x);
            return response(req, res, 100, "success", { 결과, 요약: 판정.요약, 저장: 저장, 기본택배사 });
        } catch (err) {
            logger.error(errText(err));
            return response(req, res, -200, 서버오류문구(err), false);
        }
    },
    // 손님 취소요청 거절(2026-11-20) — 처리 안 한 요청을 닫고, 주문이 「취소요청」 상태면 「결제완료」로 되돌린다.
    //   일부 요청은 주문 상태가 그대로라 상태를 바꾸는 것만으로는 요청을 닫을 길이 없었다.
    rejectCancelRequest: async (req, res, next) => {
        try {
            const decode_user = checkLevel(req.cookies.token, 0, res);
            if (!decode_user || Number(decode_user?.level) < 40) return lowLevelException(req, res);
            const { id } = req.params;
            const target = await loadOwnedRow(readPool, table_name, id, decode_user);
            if (!target) return lowLevelException(req, res);
            // loadOwnedRow 는 id·brand_id 만 준다
            const [[현재]] = await readPool.query(`SELECT trx_status, is_cancel_trans FROM ${table_name} WHERE id=?`, [id]);
            target.trx_status = 현재?.trx_status; target.is_cancel_trans = 현재?.is_cancel_trans;
            const 닫음 = await 취소요청닫기(id);
            let 되돌림 = false;
            if (Number(target.trx_status) === 1 && Number(target.is_cancel_trans) !== 1) {
                const [r] = await writePool.query(`UPDATE ${table_name} SET trx_status=5 WHERE id=? AND trx_status=1`, [id]);
                되돌림 = r?.affectedRows > 0;
            }
            if (!닫음 && !되돌림) return response(req, res, -100, "처리할 취소요청이 없습니다.", false);
            const 사유 = String(req.body?.reason ?? '').trim().slice(0, 200);
            await logTrx({ trans_id: id, brand_id: target.brand_id, kind: 'status', from_status: Number(target.trx_status), to_status: 되돌림 ? 5 : Number(target.trx_status),
                actor: actorOf(decode_user, 'admin'), note: `취소요청 거절${사유 ? ` — ${사유}` : ''}` });
            return response(req, res, 100, "success", { closed: 닫음, reverted: 되돌림 });
        } catch (err) {
            console.log(err)
            logger.error(errText(err))
            return response(req, res, -200, 서버오류문구(err), false)
        }
    },
    cancelRequest: async (req, res, next) => {
        try {
            const decode_user = checkLevel(req.cookies.token, 0, res);
            const decode_dns = checkDns(req.cookies.dns);
            const { id } = req.params;
            let data = await readPool.query(`SELECT * FROM ${table_name} WHERE id=?`, [id]);
            data = data[0][0];
            if (!data) {
                return response(req, res, -100, "주문을 찾을 수 없습니다.", false)
            }
            // 브랜드 스코프가 먼저다 — 다른 몰의 주문은 비밀번호가 맞아도 건드릴 수 없다.
            if (decode_dns?.id && data?.brand_id != decode_dns?.id) {
                return lowLevelException(req, res);
            }
            // 본인 확인은 두 갈래다.
            //   (a) 회원   : 로그인 user_id 가 주문의 user_id 와 같을 때
            //   (b) 비회원 : 주문비밀번호가 맞을 때 — 조회(get)가 쓰는 것과 똑같은 확인이다
            //
            // 예전엔 (a) 뿐이었다. 그런데 비회원 주문은 user_id 가 0 으로 저장되므로
            // (pay.controller.js: "비회원 주문은 user_id=0 이 정상") 어떤 값과도 맞지 않아
            // 취소요청이 늘 "권한이 없습니다" 로 막혔다. 전체 주문의 99.98% 가 이 경우라
            // 대부분의 손님은 스스로 취소할 길이 아예 없었고 그 부담이 가맹점 전화로 갔다.
            // (2026-08-21 가맹점이 겪은 「권한없음」이 이것이다)
            const 회원본인 = Number(decode_user?.id) > 0 && data?.user_id == decode_user?.id;
            // 판정은 order-password.js 에 둔다 — 검사(guest-cancel.mjs)가 그 함수를
            // 그대로 불러 빈 값·해시·평문 경우를 실제로 돌려 본다.
            const 비회원본인 = matchesOrderPassword(req.body?.password, data?.password);
            if (!회원본인 && !비회원본인) {
                // 왜 막혔는지 알려준다. 예전엔 회원·비회원 가리지 않고 "권한이 없습니다" 뿐이라
                // 손님은 무엇을 해야 하는지 알 수 없었다.
                if (!(Number(decode_user?.id) > 0) && !req.body?.password) {
                    return response(req, res, -100, "주문 비밀번호를 입력해 주세요.", false)
                }
                return lowLevelException(req, res);
            }
            // 취소 요청이 가능한 상태만. 출고 이후(15·20·25)는 취소가 아니라 반품 절차로 가야 하고,
            // 이미 취소요청(1)이거나 취소완료된 건은 중복 요청을 막는다.
            // 0=결제대기, 1=취소요청, 5=결제완료, 10=입고, 15=출고, 20=배송중, 25=배송완료
            // 결제대기(0)는 뺀다 — 아직 승인되지 않은 주문이라 돌려줄 돈이 없다.
            // 예전엔 여기 0 이 있어서, 결제도 안 된 주문에 취소요청이 쌓이고
            // 가맹점은 환불할 것도 없는 건을 처리해야 했다(2026-08-21 지적).
            const CANCELABLE_STATUS = [5, 10];
            if (data?.is_cancel == 1 || data?.is_cancel_trans == 1) {
                return response(req, res, -100, "이미 취소 처리된 주문입니다.", false)
            }
            if (data?.trx_status == 1) {
                return response(req, res, -100, "이미 취소 요청된 주문입니다.", false)
            }
            // 왜 안 되는지는 상태마다 다르다. 한 문장으로 뭉뚱그리면 결제도 안 한 주문에까지
            // "출고된 주문" 이라고 답하게 된다.
            if (Number(data?.trx_status) === 0) {
                return response(req, res, -100, "아직 결제가 완료되지 않은 주문입니다. 결제하지 않으시면 주문이 진행되지 않습니다.", false)
            }
            if (!CANCELABLE_STATUS.includes(Number(data?.trx_status))) {
                return response(req, res, -100, "출고된 주문은 취소할 수 없습니다. 반품/환불은 판매자에게 문의해 주세요.", false)
            }
            // 어느 상품을 몇 개 취소하고 싶은지 남긴다.
            //
            // 예전엔 trx_status 를 1 로 바꾸는 게 전부였다. 무엇을 취소하고 싶은지
            // 적을 자리가 없어서 관리자는 주문 전체를 취소하거나 고객에게 따로 물어야 했다.
            // items 를 안 보내면 예전처럼 '주문 전체' 요청으로 본다(옛 화면 호환).
            const { items, reason } = req.body ?? {};
            // 아직 처리 안 한 요청이 있으면 또 받지 않는다 — 일부 요청은 주문 상태가 그대로라 위 「이미 취소 요청된 주문」에 안 걸린다(2026-11-20).
            try {
                const [[대기]] = await readPool.query(`SELECT COUNT(*) AS n FROM transaction_cancel_requests WHERE trans_id=? AND status=0`, [id]);
                if (Number(대기?.n) > 0) return response(req, res, -100, "이미 취소요청한 상품이 있습니다. 판매자가 확인한 뒤 다시 요청해 주세요.", false);
            } catch (e) { /* 테이블이 없으면 예전처럼 진행 */ }
            // 남은 수량 전부를 요청했나 — 전부면 주문을 「취소요청」으로, 일부면 상태는 그대로 두고 요청 기록만 남긴다(네이버처럼 상품 줄 단위 요청).
            let 기록됨 = false;
            let 요청합 = 0;
            let 남은합 = 0;
            try {
                const [lines] = await readPool.query(
                    `SELECT id, order_count, cancel_count FROM transaction_orders WHERE trans_id=?`, [id]);
                const 요청 = (Array.isArray(items) ? items : [])
                    .map((x) => ({ order_id: Number(x?.order_id) || 0, qty: Math.max(0, Number(x?.qty) || 0) }))
                    .filter((x) => x.order_id && x.qty);
                // 아무것도 안 고르면 남은 수량 전부를 요청한 것으로 본다.
                const 대상 = 요청.length ? 요청 : lines.map((l) => ({
                    order_id: l.id,
                    qty: Math.max(0, (Number(l.order_count) || 0) - (Number(l.cancel_count) || 0)),
                })).filter((x) => x.qty > 0);

                남은합 = lines.reduce((s, l) => s + Math.max(0, (Number(l.order_count) || 0) - (Number(l.cancel_count) || 0)), 0);
                for (const t of 대상) {
                    const line = lines.find((l) => Number(l.id) === t.order_id);
                    if (!line) continue; // 이 주문에 없는 줄은 무시한다
                    const 남은 = Math.max(0, (Number(line.order_count) || 0) - (Number(line.cancel_count) || 0));
                    const qty = Math.min(t.qty, 남은);
                    if (qty <= 0) continue;
                    await writePool.query(
                        `INSERT INTO transaction_cancel_requests (trans_id, order_id, req_count, reason, user_id)
                         VALUES (?,?,?,?,?)`,
                        [id, t.order_id, qty, reason ?? null, decode_user?.id ?? null]);
                    요청합 += qty;
                    기록됨 = true;
                }
            } catch (e) {
                // 도중에 실패하면 일부만 남았을 수 있다 — 주문 전체 요청으로 본다(아래에서 상태를 취소요청으로)
                기록됨 = false;
                // 요청 내역을 못 남겨도 '취소요청' 자체는 접수되게 한다 —
                // 여기서 막으면 고객은 취소를 아예 못 한다. 관리자가 물어보면 되는 문제다.
                console.error('취소요청 상세 저장 실패(요청은 접수됨):', e?.sqlMessage || e?.message || e);
            }

            // 일부 요청이고 기록이 남았을 때만 상태를 그대로 둔다. 기록을 못 남겼으면(테이블 오류 등) 예전처럼 주문 전체를 취소요청으로 —
            //   그래야 가맹점이 요청을 놓치지 않는다.
            const 일부요청 = 기록됨 && 요청합 > 0 && 요청합 < 남은합;
            if (!일부요청) {
                await updateQuery(`${table_name}`, { trx_status: 1 }, id);
            }
            const 손님 = 회원본인 ? actorOf(decode_user, 'customer') : { type: 'customer', id: null, name: '비회원' };
            const 사유글 = req.body?.reason ? ` — ${String(req.body.reason).slice(0, 200)}` : '';
            await logTrx({ trans_id: id, brand_id: data?.brand_id, kind: 'cancel_request', from_status: data?.trx_status, to_status: 일부요청 ? Number(data?.trx_status) : 1,
                actor: 손님, note: (일부요청 ? `일부 취소요청(${요청합}개)` : '취소요청') + 사유글 });
            return response(req, res, 100, "success", {})
        } catch (err) {
            console.log(err)
            logger.error(errText(err))
            return response(req, res, -200, 서버오류문구(err), false)
        } finally {

        }
    },
};

const asdsadsad = async () => {
    try {
        let result = await transactionCtrl.list({
            query: {
                is_confirm: true,
                s_dt: '2024-03-13'
            }
        })
        let data = [
            ['승인번호', '구매자명', '구매자휴대폰번호', '구매금액', '구매상품', '구매시간', '주소', '결제타입'],
        ];
        console.log(result.content.length)
        for (var i = 0; i < result.content.length; i++) {
            let order_item = result.content[i];
            data.push([
                order_item?.appr_num,
                order_item?.buyer_name,
                order_item?.buyer_phone,
                order_item?.amount,
                order_item?.orders.map(itm => {
                    return `상품주문명:${itm?.order_name} 상품가:${itm?.order_amount} 배달가:${itm?.delivery_fee}`
                }).join(' / '),
                `${order_item?.trx_dt} ${order_item?.trx_tm}`,
                `${order_item?.addr} ${order_item?.detail_addr}`,
                `무통장입금`
            ])
        }


        // 새 워크북 생성
        const wb = XLSX.utils.book_new();
        // 새 워크시트 생성
        const ws = XLSX.utils.aoa_to_sheet(data);

        // 워크북에 워크시트 추가
        XLSX.utils.book_append_sheet(wb, ws, "데이터");

        // 엑셀 파일로 저장
        XLSX.writeFile(wb, '데이터.xlsx', { bookSST: true });

    } catch (err) {
        console.log(err);
    }
}
export default transactionCtrl;
