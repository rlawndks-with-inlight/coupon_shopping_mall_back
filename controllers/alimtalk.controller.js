'use strict';
import { errText, response, 서버오류문구 } from "../utils.js/util.js";
import 'dotenv/config';
import logger from "../utils.js/winston/index.js";
import { readPool, writePool } from "../config/db-pool.js";
import { requireMasterManager } from "./merchant_application.controller.js";
import { 알림톡준비상태, 새주문템플릿, 새주문단추, 템플릿채우기, 번호목록, 휴대폰정리, 휴대폰인가, 받을번호최대, 시험알림 } from "../utils.js/alimtalk.js";

// 가맹점 새 주문 알림톡 — 본사(마스터) 화면 전용(2026-12-11 사장님: "본사만 켤 수 있게").
//   과금 방식(충전형·정산형)이 정해지기 전이라 가맹점 관리자에게는 메뉴도 API 도 없다.
//   권한: 본사 사이트 + 본사 소속 관리자(레벨 40 이상) 또는 플랫폼 관리자(requireMasterManager).
//   대상 몰: 본사 아래 몰(brands.parent_id = 본사)만.

const 최소레벨 = 40;
const 시험간격초 = 30; // 같은 몰 시험 발송은 30초에 한 번

const 우리몰인가 = async (brand_id, master) => {
    if (!master?.id || !(Number(brand_id) > 0)) return false;
    const [[b]] = await readPool.query(`SELECT id FROM brands WHERE id=? AND parent_id=? AND is_delete=0`, [Number(brand_id), master.id]);
    return Boolean(b);
};
const 테이블없음 = (err) => err?.code === 'ER_NO_SUCH_TABLE';

const alimtalkCtrl = {
    // 몰 목록 + 켜짐·받을 번호·이번 달 보낸 건수·마지막 기록, 그리고 키 준비 상태(빠진 것 이름만)
    merchants: async (req, res, next) => {
        try {
            const auth = await requireMasterManager(req, res, 최소레벨);
            if (!auth) return;
            const { master } = auth;
            const 준비 = 알림톡준비상태();
            const 보기글 = 템플릿채우기(새주문템플릿, { 쇼핑몰명: '우리몰', 상품명: '과메기 1kg 외 2건', 결제금액: '45,000' }) + `\n\n[${새주문단추.name}] 단추: 그 몰 관리자 화면(예: 몰주소/manager)`;
            if (!master?.id) return response(req, res, 100, "success", { ...준비, sample: 보기글, merchants: [] });
            const [몰] = await readPool.query(
                `SELECT id, name, dns FROM brands WHERE parent_id=? AND is_delete=0 ORDER BY id DESC`, [master.id]);
            let 설정 = [], 이번달 = [], 마지막 = [], 테이블있음 = true;
            try {
                [설정] = await readPool.query(`SELECT brand_id, new_order_on, phones FROM alimtalk_settings`);
                [이번달] = await readPool.query(
                    `SELECT brand_id, COUNT(*) AS n, SUM(recv_count) AS sent FROM alimtalk_logs
                      WHERE kind='new_order' AND status='sent' AND created_at >= DATE_FORMAT(NOW(), '%Y-%m-01') GROUP BY brand_id`);
                [마지막] = await readPool.query(
                    `SELECT l.brand_id, l.kind, l.status, l.result_msg, l.created_at FROM alimtalk_logs l
                       JOIN (SELECT brand_id, MAX(id) AS id FROM alimtalk_logs GROUP BY brand_id) m ON m.id=l.id`);
            } catch (e) {
                if (!테이블없음(e)) throw e;
                테이블있음 = false;
            }
            const 찾기 = (arr, id) => arr.find((r) => Number(r.brand_id) === Number(id));
            const merchants = 몰.map((b) => {
                const s = 찾기(설정, b.id), m = 찾기(이번달, b.id), l = 찾기(마지막, b.id);
                return {
                    id: b.id, name: b.name, dns: b.dns,
                    new_order_on: Number(s?.new_order_on) === 1,
                    phones: 번호목록(s?.phones),
                    month_orders: Number(m?.n) || 0,
                    month_sent: Number(m?.sent) || 0,
                    last: l ? { kind: l.kind, status: l.status, result_msg: l.result_msg, created_at: l.created_at } : null,
                };
            });
            return response(req, res, 100, "success", { ...준비, table_ready: 테이블있음, sample: 보기글, max_phones: 받을번호최대, merchants });
        } catch (err) {
            logger.error(errText(err));
            return response(req, res, -200, 서버오류문구(err), false);
        }
    },

    // 켜기·끄기, 받을 번호 저장
    saveSettings: async (req, res, next) => {
        try {
            const auth = await requireMasterManager(req, res, 최소레벨);
            if (!auth) return;
            const { decode_user, master } = auth;
            const brand_id = Number(req.params.brand_id);
            if (!await 우리몰인가(brand_id, master)) return response(req, res, -100, '본사 아래 몰이 아닙니다.', false);
            const on = req.body?.new_order_on === true || req.body?.new_order_on === 1 || req.body?.new_order_on === '1';
            const 받은 = Array.isArray(req.body?.phones) ? req.body.phones : String(req.body?.phones ?? '').split(',');
            const 입력 = 받은.map(휴대폰정리).filter(Boolean);
            const 틀림 = 입력.filter((n) => !휴대폰인가(n));
            if (틀림.length) return response(req, res, -100, '휴대폰 번호만 넣을 수 있습니다(예: 010-1234-5678).', false);
            const phones = [...new Set(입력)];
            if (phones.length > 받을번호최대) return response(req, res, -100, `받을 번호는 ${받을번호최대}개까지 넣을 수 있습니다.`, false);
            if (on && !phones.length) return response(req, res, -100, '켜려면 받을 번호를 하나 이상 넣어 주세요.', false);
            await writePool.query(
                `INSERT INTO alimtalk_settings (brand_id, new_order_on, phones, updated_by) VALUES (?,?,?,?)
                 ON DUPLICATE KEY UPDATE new_order_on=VALUES(new_order_on), phones=VALUES(phones), updated_by=VALUES(updated_by)`,
                [brand_id, on ? 1 : 0, phones.join(','), Number(decode_user?.id) || null]);
            return response(req, res, 100, "success", { new_order_on: on, phones });
        } catch (err) {
            if (테이블없음(err)) return response(req, res, -100, '알림톡 테이블이 아직 없습니다(마이그레이션 2026-12-11_alimtalk).', false);
            logger.error(errText(err));
            return response(req, res, -200, 서버오류문구(err), false);
        }
    },

    // 시험 발송 — 저장된 받을 번호로 실제 템플릿을 보낸다(꺼져 있어도 보낼 수 있다: 켜기 전에 확인하려고)
    test: async (req, res, next) => {
        try {
            const auth = await requireMasterManager(req, res, 최소레벨);
            if (!auth) return;
            const { decode_user, master } = auth;
            const brand_id = Number(req.params.brand_id);
            if (!await 우리몰인가(brand_id, master)) return response(req, res, -100, '본사 아래 몰이 아닙니다.', false);
            const [[최근]] = await readPool.query(
                `SELECT COUNT(*) AS n FROM alimtalk_logs WHERE brand_id=? AND kind='test' AND created_at >= NOW() - INTERVAL ? SECOND`, [brand_id, 시험간격초]);
            if (Number(최근?.n) > 0) return response(req, res, -100, `시험 발송은 ${시험간격초}초에 한 번만 할 수 있습니다.`, false);
            const 결과 = await 시험알림({ brand_id, created_by: Number(decode_user?.id) || null });
            return response(req, res, 결과.ok ? 100 : -100, 결과.message, 결과.ok ? {} : false);
        } catch (err) {
            if (테이블없음(err)) return response(req, res, -100, '알림톡 테이블이 아직 없습니다(마이그레이션 2026-12-11_alimtalk).', false);
            logger.error(errText(err));
            return response(req, res, -200, 서버오류문구(err), false);
        }
    },

    // 보낸 기록(몰 하나, 최근 순)
    logs: async (req, res, next) => {
        try {
            const auth = await requireMasterManager(req, res, 최소레벨);
            if (!auth) return;
            const { master } = auth;
            const brand_id = Number(req.query?.brand_id);
            if (!await 우리몰인가(brand_id, master)) return response(req, res, -100, '본사 아래 몰이 아닙니다.', false);
            const page = Math.max(1, parseInt(req.query?.page) || 1);
            const page_size = Math.min(50, Math.max(1, parseInt(req.query?.page_size) || 20));
            const [[{ total }]] = await readPool.query(`SELECT COUNT(*) AS total FROM alimtalk_logs WHERE brand_id=?`, [brand_id]);
            const [rows] = await readPool.query(
                `SELECT l.id, l.kind, l.ref, l.trans_id, t.ord_num, l.recv_count, l.receivers, l.message, l.status, l.result_code, l.result_msg, l.created_at
                   FROM alimtalk_logs l LEFT JOIN transactions t ON t.id=l.trans_id
                  WHERE l.brand_id=? ORDER BY l.id DESC LIMIT ? OFFSET ?`, [brand_id, page_size, (page - 1) * page_size]);
            return response(req, res, 100, "success", { content: rows, total: Number(total) || 0, page, page_size });
        } catch (err) {
            if (테이블없음(err)) return response(req, res, 100, "success", { content: [], total: 0, page: 1, page_size: 20 });
            logger.error(errText(err));
            return response(req, res, -200, 서버오류문구(err), false);
        }
    },
};

export default alimtalkCtrl;
