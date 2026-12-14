'use strict';
import { checkIsManagerUrl } from "../utils.js/function.js";
import { checkLevel, lowLevelException, makeUserToken, response, settingFiles, 서버오류문구 } from "../utils.js/util.js";
import 'dotenv/config';
import logger from "../utils.js/winston/index.js";
const uploadCtrl = {
    single: async (req, res, next) => {
        try {
            // 관리자만 쓴다(관리자 화면 편집기·셀러 서류). 로그인 없이 파일을 올릴 수 있었다(2026-11-30 공격 도구).
            if (!checkLevel(req.cookies?.token, 10)) return lowLevelException(req, res);
            let files = settingFiles(req.files);
            return response(req, res, 100, "success", {
                url: files?.post_img
            });
        } catch (err) {
            console.log(err)
            logger.error(JSON.stringify(err?.response?.data || err))
            return response(req, res, -200, 서버오류문구(err), false)
        } finally {

        }
    },
    muiltiple: async (req, res, next) => {
        try {
            let files = req.files;
            console.log(files)
            return response(req, res, 100, "success", []);
        } catch (err) {
            console.log(err)
            logger.error(JSON.stringify(err?.response?.data || err))
            return response(req, res, -200, 서버오류문구(err), false)
        } finally {

        }
    },
}

export default uploadCtrl;