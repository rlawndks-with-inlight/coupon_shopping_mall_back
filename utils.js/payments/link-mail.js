'use strict';
// 결제 링크 메일(2026-12-28) — 관리자 「결제 링크 보내기」에서 「메일」을 고르면 손님 메일로 결제 링크를 보낸다.
//
// 지키는 것(문자 link-sms.js 와 같다)
//   · 메일이 안 가도 링크는 그대로다. 결과값만 돌려주고 화면에 링크와 QR 이 늘 있다.
//   · 서버가 방금 만든 링크만 넣는다. 글은 전부 꺾쇠를 풀어 넣는다(결제 내용에 태그를 적어도 글자로 보인다).
//   · 메일 업체(Resend, 미국)로 나가는 손님 정보는 메일 주소뿐이다. 손님 이름과 메모는 넣지 않는다 — 개인정보처리방침 「국외 이전」에 그렇게 적었다.
//   · 'sent' 는 메일 업체가 받았다는 뜻이다. 도착했는지, 스팸함에 갔는지는 모른다.
import { readPool } from '../../config/db-pool.js';
import { 메일보내기, 손님메일설정됨 } from '../mail.js';
import { 다듬기, 기한글 } from './link-sms.js';
import logger from '../winston/index.js';

export const 메일주소인가 = (v) => String(v ?? '').length <= 100 && /^[A-Za-z0-9._%+-]{1,64}@(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}$/.test(String(v ?? ''));

const 안전 = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const 끝말 = '주문하거나 결제를 부탁받은 적이 없으면 이 메일을 무시해 주세요.';

export const 링크메일 = ({ 몰, 상품, amount, remain_sec, url, 문의 }) => {
    const 금액 = `${Math.round(Number(amount) || 0).toLocaleString('ko-KR')}원`;
    const 줄 = [['상품', 상품], ['금액', 금액], ['결제 기한', 기한글(remain_sec)]];
    return {
        subject: `[${몰}] ${금액} 결제 링크`,
        text: [`${몰}에서 보내는 결제 링크입니다.`, '', ...줄.map(([k, v]) => `${k}: ${v}`), '', '아래 주소를 눌러 결제해 주세요.', url, '', 끝말, ...(문의 ? [`문의: ${문의}`] : [])].join('\n'),
        html: `<div style="max-width:480px;margin:0 auto;padding:24px 16px;font-family:'Malgun Gothic','Apple SD Gothic Neo',sans-serif;font-size:15px;line-height:1.7;color:#222;word-break:keep-all">`
            + `<p style="margin:0 0 20px;font-size:17px;font-weight:bold">${안전(몰)}에서 보내는 결제 링크입니다.</p>`
            + `<table style="width:100%;border-collapse:collapse;margin:0 0 24px">${줄.map(([k, v]) => `<tr><td style="padding:8px 0;width:84px;color:#666;vertical-align:top;border-bottom:1px solid #eee">${안전(k)}</td><td style="padding:8px 0;font-weight:bold;border-bottom:1px solid #eee">${안전(v)}</td></tr>`).join('')}</table>`
            + `<p style="margin:0 0 24px"><a href="${안전(url)}" style="display:block;padding:14px 0;background:#111;color:#fff;text-align:center;text-decoration:none;font-weight:bold;border-radius:6px">결제하기</a></p>`
            + `<p style="margin:0 0 20px;font-size:13px;color:#666">단추가 눌리지 않으면 이 주소를 복사해 인터넷 창에 붙여 넣으세요.<br><a href="${안전(url)}" style="color:#666;word-break:break-all">${안전(url)}</a></p>`
            + `<p style="margin:0;font-size:13px;color:#666">${끝말}${문의 ? `<br>문의: ${안전(문의)}` : ''}<br>이 메일은 보내기 전용이라 답장을 받지 못합니다.</p></div>`,
    };
};

// 반환: sent · failed · unknown(답이 없어 갔는지 모름) · bad_mail · off
export const 링크메일보내기 = async ({ brand_id, pay_ord, url, amount, remain_sec, email, 상품 }) => {
    if (!손님메일설정됨()) return 'off';
    if (!메일주소인가(email)) return 'bad_mail';
    try {
        const [[brand]] = await readPool.query(`SELECT name, phone_num FROM brands WHERE id=?`, [brand_id]);
        const 몰 = 다듬기(brand?.name, 30) || '쇼핑몰';
        const 문의 = /^[0-9-]{8,14}$/.test(String(brand?.phone_num ?? '').trim()) ? String(brand.phone_num).trim() : '';
        return await 메일보내기({ to: email, fromName: 몰, timeout: 7000, ...링크메일({ 몰, 상품: 다듬기(상품, 100), amount, remain_sec, url, 문의 }) });
    } catch (e) {
        logger.error(`[링크메일] 보내기 실패 brand_id=${brand_id} pay_ord=${pay_ord}: ${e?.sqlMessage || e?.message || e}`);
        return 'failed';
    }
};
