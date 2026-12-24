'use strict';
import { checkIsManagerUrl } from "../utils.js/function.js";
import { deleteQuery, getSelectQueryList, insertQuery, selectQuerySimple, updateQuery } from "../utils.js/query-util.js";
import { checkDns, checkLevel, isItemBrandIdSameDnsId, loadOwnedRow, lowLevelException, resolveWriteBrandId, response, settingFiles, 서버오류문구 } from "../utils.js/util.js";
import 'dotenv/config';
import logger from "../utils.js/winston/index.js";
import { readPool, writePool } from "../config/db-pool.js";
import { encForSave, decRow, decListContent, decField, blindIndex } from "../utils.js/pii.js";

const table_name = 'phone_registration';

const phoneRegistrationCtrl = {
    list: async (req, res, next) => {
        try {
            const decode_user = checkLevel(req.cookies.token, 0, res);
            const decode_dns = checkDns(req.cookies.dns);
            const { type = 'manager', brand_id, seller_id, phone_number } = req.query;

            let columns = [
                `${table_name}.*`,
                `sellers.dns`,
                `registered_user.id AS registered_user_id`,
                `registered_user.user_name AS registered_user_name`,
                `registered_user.name AS registered_name`,
                `registered_user.created_at AS registered_at`
            ]
            let sql = `SELECT ${process.env.SELECT_COLUMN_SECRET} FROM ${table_name} `;
            sql += ` LEFT JOIN users AS sellers ON ${table_name}.seller_id=sellers.id `
            // phone_registration 은 utf8mb4_unicode_ci, users 는 utf8mb4_general_ci 라 그냥 비교하면
            // 'Illegal mix of collations' 로 목록 전체가 500 이었다(관리자 가입허용 전화번호 화면). 한쪽 콜레이션을 맞춰 비교한다.
            sql += ` LEFT JOIN users AS registered_user ON (${table_name}.phone_number COLLATE utf8mb4_general_ci = registered_user.phone_num OR ${table_name}.phone_idx COLLATE utf8mb4_general_ci = registered_user.phone_idx) AND ${table_name}.brand_id=registered_user.brand_id AND registered_user.is_delete=0 `

            let whereParams = [];
            // 2026-12-24: 로그인 없이 부르면 몰 조건 없이 등록 번호·등록 회원 실명이 나갔다.
            //   · 관리자 목록(type=manager)은 레벨 10 이상만.
            //   · 가입 화면의 「등록된 번호인가」 확인(type=user)은 로그인 전이라 열어 두되, 있다/없다만 돌려준다
            //     (front: views/shop/demo-4·demo-9/auth/sign-up.js 는 content.length 만 본다).
            const 가입확인 = type != 'manager';
            if (!가입확인 && (!decode_user || Number(decode_user?.level) < 10)) {
                return lowLevelException(req, res);
            }
            if (가입확인 && !String(phone_number ?? '').trim()) {
                return response(req, res, 100, "success", { content: [], total: 0 });
            }
            if (type == 'manager') {
                if (decode_user?.level >= 20) {
                    sql += ` WHERE ${table_name}.brand_id=? `;
                    whereParams.push(decode_dns?.id ?? 0);
                } else {
                    sql += ` WHERE ${table_name}.seller_id=? `;
                    whereParams.push(decode_user?.id ?? 0);
                }
            } else {
                sql += ` WHERE ${table_name}.brand_id=? AND ${table_name}.seller_id=? AND (${table_name}.phone_number=? OR ${table_name}.phone_idx=?) `;
                whereParams.push(brand_id, seller_id, phone_number, blindIndex(phone_number));
            }
            //console.log(sql)

            let data = await getSelectQueryList(sql, columns, req.query, [], whereParams);

            if (가입확인) {
                return response(req, res, 100, "success", { content: (data?.content || []).map((r) => ({ id: r.id })), total: data?.total ?? 0 });
            }
            decListContent('phone_registration', data); // phone_number 복호화
            (data?.content || []).forEach((r) => { if (r.registered_name) r.registered_name = decField(r.registered_name); }); // JOIN된 회원 실명 복호화
            return response(req, res, 100, "success", data);
        } catch (err) {
            console.log(err)
            logger.error(JSON.stringify(err?.response?.data || err))
            return response(req, res, -200, 서버오류문구(err), false)
        } finally {

        }
    },
    get: async (req, res, next) => {
        try {
            const decode_user = checkLevel(req.cookies.token, 0, res);
            const decode_dns = checkDns(req.cookies.dns);
            if (!decode_user || Number(decode_user?.level) < 10) {
                return lowLevelException(req, res); // 2026-12-24: 비로그인으로 등록 행(복호화 전화)이 나가지 않게
            }
            const { brand_id, seller_id, phone_num } = req.params;
            let data = await readPool.query(`SELECT * FROM ${table_name} WHERE brand_id=? AND seller_id=? AND (phone_number=? OR phone_idx=?)`, [brand_id, seller_id, phone_num, blindIndex(phone_num)])
            data = data[0][0];

            //console.log(data)
            if (!isItemBrandIdSameDnsId(decode_dns, data)) {
                return lowLevelException(req, res);
            }
            decRow('phone_registration', data); // 읽기 복호화
            return response(req, res, 100, "success", data)
        } catch (err) {
            console.log(err)
            logger.error(JSON.stringify(err?.response?.data || err))
            return response(req, res, -200, 서버오류문구(err), false)
        } finally {

        }
    },
    create: async (req, res, next) => {
        try {
            const decode_user = checkLevel(req.cookies.token, 0, res);
            const decode_dns = checkDns(req.cookies.dns);
            let {
                brand_id, seller_id, phone_number
            } = req.body;
            // 가입허용 전화번호 등록은 운영자(레벨10+)만, brand_id 는 body 를 믿지 않는다.
            // 예전엔 인증 없이 아무 브랜드에 번호를 넣어 '가입 제한 브랜드' 의 전화번호 화이트리스트를 우회할 수 있었다.
            if (!decode_user || Number(decode_user?.level) < 10) {
                return lowLevelException(req, res);
            }
            brand_id = resolveWriteBrandId(decode_user, brand_id, decode_dns);
            // 등록자(registrar)도 body 를 믿지 않는다 — 바로 윗줄 brand_id 와 같은 이유다.
            //
            // [왜 고쳤나 — 2026-09-03]
            // registrar 는 '누가 등록했는지' 를 남기는 int 칸(회원 id)인데 body 값을 그대로 저장했다.
            //   · 등록 기록을 남의 id 로 남길 수 있었다 — 기록을 남기는 칸이 기록을 못 믿게 된다.
            //   · 숫자가 아닌 값이 오면 DB 가 거절해 500 이 났다(점검에서 '__점검__73218' 로 실제로 터짐).
            // 로그인한 사람은 바로 위에서 이미 확인했으므로 그 id 를 쓰면 둘 다 사라진다.
            // 관리자 화면도 registrar: user?.id 를 보내고 있었다 — 화면 동작은 그대로다.
            const registrar = Number(decode_user?.id) || 0;
            let files = settingFiles(req.files);

            let is_exist_number = await readPool.query(`SELECT * FROM ${table_name} WHERE (phone_number=? OR phone_idx=?) AND brand_id=? AND seller_id=? AND is_delete=0`, [phone_number, blindIndex(phone_number), brand_id, seller_id]);
            if (is_exist_number[0].length > 0) {
                return response(req, res, -100, "등록된 번호가 이미 존재합니다.", false)
            }

            let obj = {
                brand_id, seller_id, phone_number, registrar
            };

            obj = { ...obj, ...files };
            obj = encForSave('phone_registration', obj); // 전화번호 암호화 + blind-index

            //console.log(obj)

            let result = await insertQuery(`${table_name}`, obj);

            return response(req, res, 100, "success", {})
        } catch (err) {
            console.log(err)
            logger.error(JSON.stringify(err?.response?.data || err))
            return response(req, res, -200, 서버오류문구(err), false)
        } finally {

        }
    },
    update: async (req, res, next) => {
        try {
            const decode_user = checkLevel(req.cookies.token, 0, res);
            const decode_dns = checkDns(req.cookies.dns);
            let {
                id, phone_number, brand_id
            } = req.body;
            // 운영자만, 자기 브랜드 행만(예전엔 인증 없이 아무 행이나 갱신).
            if (!decode_user || Number(decode_user?.level) < 10) {
                return lowLevelException(req, res);
            }
            if (!(await loadOwnedRow(readPool, table_name, id, decode_user))) {
                return lowLevelException(req, res);
            }
            brand_id = resolveWriteBrandId(decode_user, brand_id, decode_dns);
            let files = settingFiles(req.files);

            let is_exist_number = await readPool.query(`SELECT * FROM ${table_name} WHERE (phone_number=? OR phone_idx=?) AND brand_id=?`, [phone_number, blindIndex(phone_number), brand_id]);
            if (is_exist_number[0].length > 0) {
                return response(req, res, -100, "등록된 번호가 이미 존재합니다.", false)
            }

            let obj = {
            };
            obj = { ...obj, ...files };

            let result = await updateQuery(`${table_name}`, obj, id);

            return response(req, res, 100, "success", {})
        } catch (err) {
            console.log(err)
            logger.error(JSON.stringify(err?.response?.data || err))
            return response(req, res, -200, 서버오류문구(err), false)
        } finally {

        }
    },
    remove: async (req, res, next) => {
        try {
            const decode_user = checkLevel(req.cookies.token, 0, res);
            const decode_dns = checkDns(req.cookies.dns);
            const { id } = req.params;
            // 운영자만, 자기 브랜드 행만(예전엔 인증 없이 삭제 가능).
            if (!decode_user || Number(decode_user?.level) < 10) {
                return lowLevelException(req, res);
            }
            if (!(await loadOwnedRow(readPool, table_name, id, decode_user))) {
                return lowLevelException(req, res);
            }
            let result = await deleteQuery(`${table_name}`, {
                id
            })
            return response(req, res, 100, "success", {})
        } catch (err) {
            console.log(err)
            logger.error(JSON.stringify(err?.response?.data || err))
            return response(req, res, -200, 서버오류문구(err), false)
        } finally {

        }
    },
};

export default phoneRegistrationCtrl;
