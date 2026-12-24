// 셀러(users, level=10) 행 중 비로그인 손님 화면에 내보내도 되는 칸.
//   front: src/views/shop/demo-{1,2,3,6,7,8}/seller/[id].js, src/views/blog/seller/id/demo-{1..5}.js,
//          몰 첫 화면의 셀러 묶음(GET /api/shop/ 의 sellers, shop_obj 의 sellers 칸)
//   (그 화면들이 실제로 쓰는 값은 nickname / seller_name / background_img / sns_obj / id / products 뿐)
// 예전엔 SELECT * 를 그대로 내려서, 복호화된 실명·전화번호·계좌번호·사업자번호·계약서/신분증 이미지까지
// 비로그인으로 새어나갔다. GET /api/sellers/:id 는 이 목록을 써 왔고, 몰 설정(GET /api/shop/)은
// 2026-12-24 까지 빠져 있었다(정산계좌·예금주가 F12 로 보였다).
export const SELLER_PUBLIC_COLUMNS = [
    'id',
    'brand_id',
    'level',
    'user_name',
    'nickname',
    'seller_name',
    'comment',
    'profile_img',
    'background_img',
    'seller_logo_img',
    'seller_color',
    'seller_demo_num',
    'seller_brand',
    'seller_category',
    'seller_property',
    'seller_range_u',
    'seller_range_o',
    'sns_obj',
    'theme_css',
    'dns',
    'created_at',
];

export const pickPublicSeller = (row = {}) => {
    let result = {};
    for (const key of SELLER_PUBLIC_COLUMNS) {
        if (row && key in row) result[key] = row[key];
    }
    return result;
};
