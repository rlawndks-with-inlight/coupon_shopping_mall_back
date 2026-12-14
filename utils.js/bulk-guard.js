import { redisClient } from '../config/redis-client.js';
import logger from './winston/index.js';

// 관리자 목록 API 로 주문·회원을 통째로 긁어 가는 것을 막는 계정별 하루 조회 한도.
//
// 2026-12-03 본사 마스터 계정(비밀번호가 공개 GitHub 저장소 코드에 적혀 있었다)으로
// 주문 목록을 100건씩 6,601쪽(약 66만 건, 121MB) 받아 갔다. 비밀번호를 바꿔도 다음 유출 때 같은 일이 생기니
// 한 계정이 하루에 받아 갈 수 있는 행 수에 상한을 둔다. 화면에서 일하는 관리자는 이만큼 넘길 일이 없다.
//
// 한도: .env LIST_ROWS_PER_DAY(기본 50000). 종류별로 LIST_ROWS_PER_DAY_TRANSACTIONS 처럼 따로 줄 수 있다. 0 이면 끈다.
// 셈은 Redis(백엔드 프로세스 여러 개가 같이 본다)에, Redis 가 없으면 프로세스 메모리에 한다.
export const 대량조회문구 = '오늘 조회할 수 있는 양을 넘었습니다. 내일 다시 조회하거나 본사에 문의해 주세요.';

const 기본한도 = 50000;

export const 하루한도 = (kind) => {
    const 종류별 = process.env[`LIST_ROWS_PER_DAY_${String(kind).toUpperCase()}`];
    const v = Number(종류별 ?? process.env.LIST_ROWS_PER_DAY ?? 기본한도);
    return Number.isFinite(v) && v >= 0 ? v : 기본한도;
};

// 날짜 경계는 한국 시간 자정.
const 오늘 = () => new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10).replaceAll('-', '');
const 열쇠 = (kind, user) => `bulk:${kind}:${user?.id ?? 0}:${오늘()}`;

const 메모리 = new Map();

const 읽기 = async (k) => {
    try {
        if (redisClient?.isOpen) return Number((await redisClient.get(k)) ?? 0) || 0;
    } catch (e) { /* Redis 가 흔들리면 메모리로 */ }
    return Number(메모리.get(k) ?? 0) || 0;
};

const 더하기 = async (k, n) => {
    try {
        if (redisClient?.isOpen) {
            const v = await redisClient.incrBy(k, n);
            await redisClient.expire(k, 26 * 3600);
            return Number(v) || 0;
        }
    } catch (e) { /* Redis 가 흔들리면 메모리로 */ }
    if (메모리.size > 5000) 메모리.clear();
    const v = (Number(메모리.get(k) ?? 0) || 0) + n;
    메모리.set(k, v);
    return v;
};

// 조회 전에 부른다. false 면 막는다.
export const 대량조회허용 = async (user, kind) => {
    const 상한 = 하루한도(kind);
    if (!user || 상한 <= 0) return true;
    const 지금 = await 읽기(열쇠(kind, user));
    if (지금 >= 상한) {
        logger.error(`[대량조회 한도] user=${user.id} level=${user.level} brand=${user.brand_id} kind=${kind} 오늘=${지금}행 상한=${상한}`);
        return false;
    }
    return true;
};

// 조회 뒤에 받아 간 행 수를 더한다. 상한의 절반을 넘는 순간 한 번 기록을 남긴다(이상 징후 확인용).
export const 대량조회기록 = async (user, kind, rows) => {
    const n = Number(rows) || 0;
    if (!user || n <= 0) return;
    const 상한 = 하루한도(kind);
    if (상한 <= 0) return;
    const 합 = await 더하기(열쇠(kind, user), n);
    if (합 - n < 상한 / 2 && 합 >= 상한 / 2) {
        logger.error(`[대량조회 절반 도달] user=${user.id} level=${user.level} brand=${user.brand_id} kind=${kind} 오늘=${합}행 상한=${상한}`);
    }
};
