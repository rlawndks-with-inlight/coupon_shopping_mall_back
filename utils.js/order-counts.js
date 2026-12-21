'use strict';
import { readPool } from '../config/db-pool.js';
import { 요청대기주문, 주문목록식 } from './cancel.js';

// 처리 안 한 주문 수 — 관리자 왼쪽 메뉴 「결제완료」「취소요청」 옆 숫자(2026-11-23)와
//   새 주문 알림톡의 「신규주문 N건 · 취소요청 N건」(2026-12-15)이 같은 값을 쓴다. 숫자가 어긋나지 않게 한 곳에서 센다.
//   그 상태에 남아 있는 주문 수다 — 다른 상태로 옮기면 줄어든다. 조건은 주문 목록의 그 메뉴와 같다.
//   범위: 주문 목록이 보는 범위(transaction.controller 주문범위). 안 주면 그 몰 전체(몰 대표 관리자가 보는 범위).
export const 처리대기건수 = async (brand_id, 범위 = null) => {
    const t = 'transactions';
    const 조건 = 범위 ?? { sql: ` ${t}.brand_id=? `, params: [Number(brand_id) || 0] };
    const 살아있는 = ` FROM ${t} WHERE ${조건.sql} AND ${t}.is_cancel=0 AND ${t}.is_cancel_trans=0 AND ${t}.is_delete=0 `;
    // 「취소요청」은 일부 상품만 요청한 주문(상태는 결제완료 그대로)도 넣는다 — 목록의 cancel_status=1 과 같게
    const 대기식 = 주문목록식(await 요청대기주문(brand_id), t);
    const [[[결제완료]], [[취소요청]]] = await Promise.all([
        readPool.query(`SELECT COUNT(*) AS n ${살아있는} AND ${t}.trx_status=5`, 조건.params),
        readPool.query(`SELECT COUNT(*) AS n ${살아있는} AND (${t}.trx_status=1${대기식 ? ` OR ${대기식}` : ''})`, 조건.params),
    ]);
    return { paid: Number(결제완료?.n) || 0, cancel_request: Number(취소요청?.n) || 0 };
};
