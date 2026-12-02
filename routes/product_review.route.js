import express from 'express';
import { productReviewCtrl } from '../controllers/index.js';

const router = express.Router(); // eslint-disable-line new-cap

// ⚠ 고정 경로(summary·writable·manage)는 '/:id' 보다 앞에 둔다 — 뒤에 두면 :id 가 먹어 버린다.
router
    .route('/')
    .get(productReviewCtrl.list)
    .post(productReviewCtrl.create);
router.route('/summary').get(productReviewCtrl.summary);     // 평균·별점 분포·사진
router.route('/writable').get(productReviewCtrl.writable);   // 내 주문 줄별 작성 가능 여부
router.route('/guest/writable').post(productReviewCtrl.guestWritable); // 비회원: 주문 줄별 작성 가능 여부(몸통에 전화번호·주문비밀번호)
router.route('/guest').post(productReviewCtrl.guestCreate);               // 비회원 작성
router.route('/guest/:id').put(productReviewCtrl.guestUpdate);            // 비회원 수정
router.route('/guest/:id/delete').post(productReviewCtrl.guestRemove);    // 비회원 삭제(몸통이 필요해 DELETE 대신 POST)
router.route('/recipient/writable').post(productReviewCtrl.recipientWritable); // 받은 분: 송장번호+휴대폰으로 받은 주문 줄 판정
router.route('/recipient').post(productReviewCtrl.recipientCreate);              // 받은 분 작성
router.route('/recipient/:id').put(productReviewCtrl.recipientUpdate);           // 받은 분 수정
router.route('/recipient/:id/delete').post(productReviewCtrl.recipientRemove);   // 받은 분 삭제
router.route('/open').post(productReviewCtrl.openCreate);                         // 누구나 쓰기(③, 로그인 회원)
router.route('/manage').get(productReviewCtrl.manage);       // 관리자 목록(전 상품)
router.route('/:id/verify').post(productReviewCtrl.verify);  // 누구나 쓰기 후기를 나중에 구매 확인
router.route('/:id/reply').put(productReviewCtrl.reply);     // 판매자 답글
router.route('/:id/hide').put(productReviewCtrl.hide);       // 숨김/해제
router.route('/:id/contact').get(productReviewCtrl.contact); // 숨길 때 작성자 연락처(관리자)
router.route('/:id/best').put(productReviewCtrl.best);       // BEST 지정/해제
router.route('/:id/helpful').put(productReviewCtrl.helpful); // 도움돼요 누르기/취소(회원)
router
    .route('/:id')
    .get(productReviewCtrl.get)
    .put(productReviewCtrl.update)
    .delete(productReviewCtrl.remove)

export default router;
