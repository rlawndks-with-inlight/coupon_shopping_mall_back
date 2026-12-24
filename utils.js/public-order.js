// 손님에게 나가는 주문 행에서 결제사 키를 뺀다(2026-12-24).
//   transactions.* 를 그대로 내려서, 손님이 자기 주문을 조회하면 그 몰의 pay_key 가 F12 로 보였다
//   (수기결제·인증결제 주문은 결제 때 쓴 키를 행에 저장한다).
//   이 값을 쓰는 화면은 관리자 취소뿐이다(front: pages/manager/orders/trx·trx-cancel) — 관리자 응답은 그대로 둔다.
export const 손님주문 = (rows) => {
    (Array.isArray(rows) ? rows : [rows]).forEach((r) => { if (r && typeof r === 'object') delete r.pay_key; });
    return rows;
};
