'use strict';
import { 공개용상품목록 } from "../utils.js/public-product.js";
import { deleteQuery, getSelectQueryList, insertQuery, selectQuerySimple, updateQuery } from "../utils.js/query-util.js";
import { checkDns, checkLevel, isItemBrandIdSameDnsId, lowLevelException, response, settingFiles, 서버오류문구 } from "../utils.js/util.js";
import 'dotenv/config';
import logger from "../utils.js/winston/index.js";
import { readPool } from "../config/db-pool.js";
const table_name = 'user_wishs';

const userWishCtrl = {
    list: async (req, res, next) => {
        try {

            const decode_user = checkLevel(req.cookies.token, 0, res);
            const decode_dns = checkDns(req.cookies.dns);
            const { } = req.query;
            if (!decode_user) {
                return lowLevelException(req, res);
            }
            let columns = [
                `${table_name}.*`,
            ]
            let sql = `SELECT ${process.env.SELECT_COLUMN_SECRET} FROM ${table_name} `;
            if (decode_user?.level >= 40) {
                columns.push(`products.product_name`);
                columns.push(`users.user_name`);
                sql += ` LEFT JOIN users ON ${table_name}.user_id=users.id `;
                sql += ` LEFT JOIN products ON ${table_name}.product_id=products.id `;
            }

            let params = [];
            sql += ` WHERE ${table_name}.brand_id=? `;
            params.push(decode_dns?.id ?? 0);
            if (!(decode_user?.level >= 40)) {
                sql += ` AND ${table_name}.user_id=? `;
                params.push(decode_user?.id ?? 0);
            }

            let data = await getSelectQueryList(sql, columns, req.query, [], params);
            for (var i = 0; i < data?.content.length; i++) {
                data.content[i].lang_obj = JSON.parse(data.content[i]?.lang_obj ?? '{}');
            }

            return response(req, res, 100, "success", data);
        } catch (err) {
            console.log(err)
            logger.error(JSON.stringify(err?.response?.data || err))
            return response(req, res, -200, 서버오류문구(err), false)
        } finally {

        }
    },
    items: async (req, res, next) => {
        try {

            const decode_user = checkLevel(req.cookies.token, 0, res);
            const decode_dns = checkDns(req.cookies.dns);
            const { } = req.query;

            let sql = `SELECT * FROM ${table_name} `;
            sql += ` WHERE ${table_name}.user_id=? AND brand_id=? ORDER BY id DESC `;

            let data = await readPool.query(sql, [decode_user?.id ?? 0, decode_dns?.id ?? 0]);
            data = data[0];
            //console.log(data)
            data = data.map(item => {
                return item?.product_id
            })
            data.unshift(0);
            const placeholders = data.map(() => '?').join(',');
            let items = await readPool.query(`SELECT * FROM products WHERE id IN (${placeholders}) `, data);
            items = 공개용상품목록(items[0], decode_user); // 위탁자 연락처·관리 메모 빼기
            for (var i = 0; i < items?.length; i++) {
                items[i].lang_obj = JSON.parse(items[i].lang_obj ?? '{}')
            }

            return response(req, res, 100, "success", items);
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
            const { id } = req.params;
            let data = await readPool.query(`SELECT * FROM ${table_name} WHERE id=?`, [id])
            data = data[0][0];
            if (!isItemBrandIdSameDnsId(decode_dns, data)) {
                return lowLevelException(req, res);
            }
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
            const {
                product_id
            } = req.body;
            let files = settingFiles(req.files);
            if (!decode_user) {
                return response(req, res, -100, "로그인을 해주세요.", false)
            }
            let exist_wish = await readPool.query(`SELECT * FROM ${table_name} WHERE product_id=? AND user_id=?`, [product_id, decode_user?.id]);
            exist_wish = exist_wish[0];
            if (exist_wish.length > 0) {
                return response(req, res, -100, "이미 찜한 상품입니다.", false)
            }
            let obj = {
                product_id,
                user_id: decode_user?.id,
                brand_id: decode_dns?.id
            };

            obj = { ...obj, ...files };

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
            const {
                id
            } = req.body;
            let files = settingFiles(req.files);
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
            // 본인 찜만(운영자는 자기 브랜드). 예전엔 인증 없이 id 로 아무 찜이나 하드삭제됐다.
            if (!(decode_user?.id > 0)) return lowLevelException(req, res);
            const row = (await readPool.query(`SELECT id, user_id, brand_id FROM ${table_name} WHERE id=? LIMIT 1`, [id]))[0][0];
            if (!row) return response(req, res, 100, "success", {}); // 이미 없음(멱등)
            const isOwner = Number(row.user_id) === Number(decode_user.id);
            const isStaffOfBrand = Number(decode_user?.level) >= 10 && (Number(decode_user?.level) >= 50 || Number(row.brand_id) === Number(decode_user?.brand_id));
            if (!isOwner && !isStaffOfBrand) return lowLevelException(req, res);
            let result = await deleteQuery(`${table_name}`, {
                id
            }, true)
            return response(req, res, 100, "success", {})
        } catch (err) {
            console.log(err)
            logger.error(JSON.stringify(err?.response?.data || err))
            return response(req, res, -200, 서버오류문구(err), false)
        } finally {

        }
    },
};

export default userWishCtrl;
