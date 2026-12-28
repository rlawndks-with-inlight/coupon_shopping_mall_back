'use strict';
import { canWriteBrand, checkDns, checkLevel, errText, lowLevelException, response, 서버오류문구 } from "../utils.js/util.js";
import 'dotenv/config';
import logger from "../utils.js/winston/index.js";
import { readPool, writePool } from "../config/db-pool.js";
import { isShopgoMerchant } from "../utils.js/is-shopgo.js";
import { 알림준비상태, 새주문글, 관리자주소, 설정읽기, 휴대폰정리, 휴대폰인가, 받을번호최대, 시험알림 } from "../utils.js/order-alert.js";

// 새 주문 알림(문자) 설정 — 가맹점 관리자가 자기 몰 것을 직접 켜고 받을 번호를 넣는다(2026-12-28 사장님).
//   처음(2026-12-11)엔 본사 화면에서만 켰다. 지금 본사 화면에는 없다.
//   권한: 관리자(레벨 40 이상)가 자기 몰만. 최상위 관리자(50)는 보고 있는 몰. 샵고 가맹점만 쓴다(우리 문자 계정으로 나간다).

const 시험간격초 = 30; // 시험 문자는 30초에 한 번

const 내몰 = async (req, res) => {
    const decode_user = checkLevel(req.cookies.token, 40, res);
    const brand_id = Number(checkDns(req.cookies.dns)?.id) || 0;
    if (!decode_user || !(brand_id > 0) || !canWriteBrand(decode_user, brand_id)) {
        await lowLevelException(req, res);
        return null;
    }
    const [[brand]] = await readPool.query(`SELECT id, name, dns, parent_id FROM brands WHERE id=? AND is_delete=0`, [brand_id]);
    if (!isShopgoMerchant(brand)) {
        await response(req, res, -100, '새 주문 알림을 쓸 수 없는 쇼핑몰입니다.', false);
        return null;
    }
    return { brand, user_id: Number(decode_user.id) || null };
};
const 실패 = (req, res, err) => {
    logger.error(errText(err));
    return response(req, res, -200, 서버오류문구(err), false);
};

const orderAlertCtrl = {
    // 설정 + 나가는 글 보기 + 이번 달 보낸 수
    get: async (req, res, next) => {
        try {
            const 몰 = await 내몰(req, res);
            if (!몰) return;
            const { brand } = 몰;
            const 설정 = await 설정읽기(brand.id);
            const [[이번달]] = await readPool.query(
                `SELECT COUNT(*) AS n, IFNULL(SUM(recv_count), 0) AS sent FROM alimtalk_logs
                  WHERE brand_id=? AND kind='new_order' AND status='sent' AND created_at >= DATE_FORMAT(NOW(), '%Y-%m-01')`, [brand.id]);
            return response(req, res, 100, "success", {
                ready: 알림준비상태().ready,
                new_order_on: 설정.new_order_on, phones: 설정.phones, max_phones: 받을번호최대,
                sample: 새주문글({ 몰: brand.name, 신규주문: 1, 취소요청: 0, 주소: 관리자주소(brand.dns) }),
                month_orders: Number(이번달?.n) || 0, month_sent: Number(이번달?.sent) || 0,
            });
        } catch (err) {
            return 실패(req, res, err);
        }
    },

    // 켜기·끄기, 받을 번호 저장
    save: async (req, res, next) => {
        try {
            const 몰 = await 내몰(req, res);
            if (!몰) return;
            const on = req.body?.new_order_on === true || req.body?.new_order_on === 1 || req.body?.new_order_on === '1';
            const 받은 = Array.isArray(req.body?.phones) ? req.body.phones : String(req.body?.phones ?? '').split(',');
            const phones = [...new Set(받은.map(휴대폰정리).filter(Boolean))];
            if (phones.some((n) => !휴대폰인가(n))) return response(req, res, -100, '휴대폰 번호만 넣을 수 있습니다(예: 010-1234-5678).', false);
            if (phones.length > 받을번호최대) return response(req, res, -100, `받을 번호는 ${받을번호최대}개까지 넣을 수 있습니다.`, false);
            if (on && !phones.length) return response(req, res, -100, '켜려면 받을 번호를 하나 이상 넣어 주세요.', false);
            await writePool.query(
                `INSERT INTO alimtalk_settings (brand_id, new_order_on, phones, updated_by) VALUES (?,?,?,?)
                 ON DUPLICATE KEY UPDATE new_order_on=VALUES(new_order_on), phones=VALUES(phones), updated_by=VALUES(updated_by)`,
                [몰.brand.id, on ? 1 : 0, phones.join(','), 몰.user_id]);
            return response(req, res, 100, "success", { new_order_on: on, phones });
        } catch (err) {
            return 실패(req, res, err);
        }
    },

    // 시험 문자 — 저장된 받을 번호로 실제 문자를 보낸다(꺼져 있어도 된다: 켜기 전에 확인하려고)
    test: async (req, res, next) => {
        try {
            const 몰 = await 내몰(req, res);
            if (!몰) return;
            const [[최근]] = await readPool.query(
                `SELECT COUNT(*) AS n FROM alimtalk_logs WHERE brand_id=? AND kind='test' AND created_at >= NOW() - INTERVAL ? SECOND`, [몰.brand.id, 시험간격초]);
            if (Number(최근?.n) > 0) return response(req, res, -100, `시험 문자는 ${시험간격초}초에 한 번만 보낼 수 있습니다.`, false);
            const 결과 = await 시험알림({ brand_id: 몰.brand.id, created_by: 몰.user_id });
            return response(req, res, 결과.ok ? 100 : -100, 결과.message, 결과.ok ? {} : false);
        } catch (err) {
            return 실패(req, res, err);
        }
    },

    // 보낸 기록(최근 순)
    logs: async (req, res, next) => {
        try {
            const 몰 = await 내몰(req, res);
            if (!몰) return;
            const page = Math.max(1, parseInt(req.query?.page) || 1);
            const page_size = Math.min(50, Math.max(1, parseInt(req.query?.page_size) || 10));
            const [[{ total }]] = await readPool.query(`SELECT COUNT(*) AS total FROM alimtalk_logs WHERE brand_id=?`, [몰.brand.id]);
            const [content] = await readPool.query(
                `SELECT l.id, l.kind, t.ord_num, l.receivers, l.message, l.status, l.result_msg, l.created_at
                   FROM alimtalk_logs l LEFT JOIN transactions t ON t.id=l.trans_id AND t.brand_id=l.brand_id
                  WHERE l.brand_id=? ORDER BY l.id DESC LIMIT ? OFFSET ?`, [몰.brand.id, page_size, (page - 1) * page_size]);
            return response(req, res, 100, "success", { content, total: Number(total) || 0, page, page_size });
        } catch (err) {
            return 실패(req, res, err);
        }
    },
};

export default orderAlertCtrl;
