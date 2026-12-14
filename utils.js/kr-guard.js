// 관리자 기능은 국내 IP 에서만 (2026-12-14).
//
// 12/3 부터 해외 서버(캐나다 VPS)가 본사 최고관리자 계정으로 5분마다 로그인했고,
// 12/13 에는 해외 IP 들이 몰 관리자 계정으로 결제모듈을 추가하는 일이 있었다.
// 손님 화면(쇼핑·주문·결제·손님 로그인)은 해외 손님이 쓰므로 그대로 두고,
// 관리자(레벨 10 이상) 쪽만 막는다.
//
// 나라 판정은 nginx 가 한다(APNIC 할당표의 KR 대역 → X-Client-KR: 1/0).
//   - api.shopgo.co.kr 로 바로 온 요청: 백엔드 nginx 가 접속 IP 로 판정
//   - 몰 주소(/api 되넘김)로 온 요청: 몰 화면 서버 nginx 가 판정한 값을 백엔드 nginx 가 그대로 넘김
// 머리말이 없으면(nginx 를 거치지 않은 요청) 해외로 본다.
// ADMIN_KR_ONLY=1 일 때만 켠다 — 로컬 개발(nginx 없음)에서는 꺼져 있다. 운영 .env 에만 둔다.
import { checkLevel } from "./util.js";

export const 해외관리자문구 = '해외에서는 관리자 기능을 쓸 수 없습니다. 국내에서 접속해 주세요.';
export const 관리자레벨 = 10;

export const 국내제한켜짐 = () => String(process.env.ADMIN_KR_ONLY ?? '') === '1';
export const 국내요청 = (req) => String(req?.headers?.['x-client-kr'] ?? '') === '1';

// 이 계정(레벨)이 지금 이 요청에서 막혀야 하나
export const 해외관리자막힘 = (req, level) =>
    국내제한켜짐() && Number(level) >= 관리자레벨 && !국내요청(req);

const 막음응답 = (req, res) => res.status(403).json({ result: -403, message: 해외관리자문구, data: false });

// 입구에서 한 번에.
//   - 해외 요청이 관리자 토큰(레벨 10 이상)을 들고 오면 토큰을 없는 것으로 본다.
//     관리자 API 는 권한 없음으로 막히고, 손님 화면(쇼핑·로그아웃 등)은 비로그인처럼 그대로 된다.
//     (요청을 통째로 막으면 해외에 나간 관리자가 몰 손님 화면도 못 보고 로그아웃도 못 한다.)
//   - 입점 신청(가맹점 관리)은 해외에서 통째로 막는다.
export const 관리자해외차단 = (req, res, next) => {
    if (!국내제한켜짐() || 국내요청(req)) return next();
    if (String(req.originalUrl || '').startsWith('/api/merchant-application')) return 막음응답(req, res);
    const 사용자 = checkLevel(req.cookies?.token, 0);
    if (사용자 && Number(사용자.level) >= 관리자레벨 && req.cookies) delete req.cookies.token;
    return next();
};
