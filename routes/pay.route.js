import express from 'express';
import validate from 'express-validation';
import { payCtrl } from '../controllers/index.js';

const router = express.Router(); // eslint-disable-line new-cap


router
    .route('/result')
    .post(payCtrl.result);
router
    .route('/cancel')
    .post(payCtrl.cancel);
// 부분취소 — 주문 '줄' 단위. 조회(GET)로 남은 수량을 보고, 실행(POST)으로 취소한다.
// ⚠ '/:trx_type' 보다 먼저 둔다. 뒤에 두면 trx_type='cancel-partial' 로 잡혀 결제 시도가 된다.
router
    .route('/cancel-partial/:id')
    .get(payCtrl.cancelState)
    .post(payCtrl.cancelPartial);
// 부분취소 미리보기 — 실제 취소 없이 환불액·배송비 차감만 계산한다(2026-11-20)
router
    .route('/cancel-partial/:id/preview')
    .post(payCtrl.cancelPreview);
router
    .route('/payletter/callback')
    .post(payCtrl.payletterCallback);
router
    .route('/payletter/return')
    .get(payCtrl.payletterReturn)
    .post(payCtrl.payletterReturn);
router
    .route('/forspay/callback')
    .post(payCtrl.forspayCallback);
router
    .route('/forspay/return')
    .get(payCtrl.forspayReturn)
    .post(payCtrl.forspayReturn);
router
    .route('/forspay/confirm')
    .get(payCtrl.forspayConfirm)
    .post(payCtrl.forspayConfirm);
router
    .route('/forspay/verify')
    .post(payCtrl.forspayVerify);
router
    .route('/forspay/fail-reason')
    .post(payCtrl.forspayFailReason);
// 링크결제(2026-12-23) — 기다리는 화면이 쓴다. 상태 묻기 · 새 링크 받기 · 그만두기
router
    .route('/forspay/link/status')
    .post(payCtrl.forspayLinkStatus);
router
    .route('/forspay/link/reissue')
    .post(payCtrl.forspayLinkReissue);
router
    .route('/forspay/link/close')
    .post(payCtrl.forspayLinkClose);
// 결제 링크를 문자로 (다시) 보내기 — 주문을 만들 때와 새 링크를 받을 때는 서버가 알아서 보낸다
router
    .route('/forspay/link/sms')
    .post(payCtrl.forspayLinkSms);
router
    .route('/:trx_type')
    .post(payCtrl.ready);

export default router;
