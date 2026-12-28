import express from 'express';
import { payLinkCtrl } from '../controllers/index.js';

// 결제 링크 보내기 — 가맹점 관리자가 자기 몰 것만. 권한은 pay_link.controller 의 내몰() 이 본다.
const router = express.Router(); // eslint-disable-line new-cap

router.route('/').get(payLinkCtrl.list).post(payLinkCtrl.create);
router.route('/:id/resend').post(payLinkCtrl.resend);
router.route('/:id/memo').post(payLinkCtrl.memo);
router.route('/:id/close').post(payLinkCtrl.close);
router.route('/:id/refund').post(payLinkCtrl.refund);

export default router;
