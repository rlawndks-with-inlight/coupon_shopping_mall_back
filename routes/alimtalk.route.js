import express from 'express';
import { alimtalkCtrl } from '../controllers/index.js';

// 가맹점 새 주문 알림톡 — 본사(마스터) 화면 전용. 권한은 alimtalk.controller 가 본다(requireMasterManager).
const router = express.Router(); // eslint-disable-line new-cap

router.route('/merchants').get(alimtalkCtrl.merchants);
router.route('/logs').get(alimtalkCtrl.logs);
router.route('/settings/:brand_id').put(alimtalkCtrl.saveSettings);
router.route('/test/:brand_id').post(alimtalkCtrl.test);

export default router;
