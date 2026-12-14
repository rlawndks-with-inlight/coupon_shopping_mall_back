'use strict';
import axios from 'axios';
import 'dotenv/config';

const PAYVERY_URL = process.env.PAYVERY_URL
const payveryCtrl = {
    login: async () => {
        try {
            let obj = {
                brand_id: 16,
                // 계정 정보는 코드에 두지 않는다(이 저장소가 공개였고, 여기 적힌 본사 비밀번호로 2026-11~12 침입이 있었다).
                user_name: process.env.LEGACY_SYNC_USER_NAME,
                user_pw: process.env.LEGACY_SYNC_USER_PW,
            }
            let result = await axios.post(`${PAYVERY_URL}/api/v1/auth/sign-in`,obj);

        } catch (err) {
            return false;
        }
    },
    mcht: {
        get: async () => {
            try {

            } catch (err) {
                return false;
            }
        },
        create: async () => {
            try {

            } catch (err) {
                return false;
            }
        },
        delete: async () => {
            try {

            } catch (err) {
                return false;
            }
        },
    },
    pay: {
        gateways: async () => {
            try {

            } catch (err) {
                return false;
            }
        },
    }
};

export default payveryCtrl;
