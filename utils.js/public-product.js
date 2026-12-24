// 상품 행에서 손님에게 나가면 안 되는 칸을 지운다(2026-12-24).
//
// 상품 목록·상세는 products.* 를 그대로 내려서, 화면에는 안 보이지만 개발자 도구(F12)로
// 위탁자 이름·휴대폰, 관리 메모, 상품을 올린 관리자 로그인 아이디가 보였다.
// X-Shop-Dns 머리말이나 brand_id 만 바꾸면 어느 몰이든 쪽을 넘겨 가며 모을 수 있었다
// (그랑파리(5) 위탁 상품 4만여 개에 위탁자 휴대폰 898개).
// 손님 화면은 이 칸들을 하나도 쓰지 않는다(프론트 manager 밖 검색 0건). 가게 이름은 seller_name 이라 남긴다.
export const 상품비공개칸 = [
    'consignment_none_user_name',      // 위탁자 이름(회원 아닌 위탁자)
    'consignment_none_user_phone_num', // 위탁자 휴대폰
    'consignment_user_id',             // 위탁자 회원 번호
    'consignment_fee',                 // 위탁 수수료
    'consignment_fee_type',
    'memo',                            // 관리 메모
    'user_name',                       // 상품을 올린 관리자 로그인 아이디
];

// 그 상품의 몰 관리자(레벨 10 이상, 같은 몰)거나 본사(50 이상)면 원래대로 본다.
// 몰은 요청의 dns 가 아니라 상품 행의 brand_id 로 따진다 — 상세는 brand_id 를 쿼리로 받기 때문이다.
export const 상품관리자인가 = (decode_user, brand_id) => {
    const lv = Number(decode_user?.level) || 0;
    if (lv >= 50) return true;
    const b = Number(brand_id) || 0;
    return lv >= 10 && b > 0 && Number(decode_user?.brand_id) === b;
};

export const 공개용상품 = (row, decode_user) => {
    if (!row || typeof row !== 'object') return row;
    if (상품관리자인가(decode_user, row.brand_id)) return row;
    for (const k of 상품비공개칸) delete row[k];
    return row;
};

export const 공개용상품목록 = (rows, decode_user) => {
    (Array.isArray(rows) ? rows : []).forEach((r) => 공개용상품(r, decode_user));
    return rows;
};
