import express from 'express';
import { orderAlertCtrl } from '../controllers/index.js';

// 새 주문 알림(문자) — 가맹점 관리자가 자기 몰 것만. 권한은 order_alert.controller 의 내몰() 이 본다.
const router = express.Router(); // eslint-disable-line new-cap

router.route('/').get(orderAlertCtrl.get).put(orderAlertCtrl.save);
router.route('/test').post(orderAlertCtrl.test);
router.route('/logs').get(orderAlertCtrl.logs);

export default router;
