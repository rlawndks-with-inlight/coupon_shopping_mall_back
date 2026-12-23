-- ============================================================================
-- 링크결제 문자 — 보낸 횟수를 세는 기록
-- 날짜: 2026-12-23
--
-- 누구나 아무 번호나 넣을 수 있어 주문·번호·접속한 곳·몰마다 보내는 횟수를 제한한다(utils.js/payments/link-sms.js).
-- 번호와 접속 주소는 그대로 두지 않는다 — 같은 값인지만 알 수 있는 해시(phone_key·ip_key)로 남긴다.
-- 문자 내용과 링크 주소도 남기지 않는다.
--
-- 안전성: 새 표 하나뿐이다. 기존 표는 건드리지 않는다.
-- ⚠ hasColumn 은 「없음」을 프로세스 내내 기억한다 — 백엔드 재시작보다 먼저 돌릴 것.
-- ▶ 여러 번 돌려도 안전하다(이미 있으면 건너뜀).
-- ============================================================================
CREATE TABLE IF NOT EXISTS pay_link_sms (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  brand_id INT NOT NULL,
  pay_ord VARCHAR(100) NOT NULL COMMENT '우리 결제 번호(ord_num 또는 pay_group)',
  issue TINYINT NOT NULL DEFAULT 1 COMMENT '그 주문의 몇 번째 링크인가',
  phone_key CHAR(64) NOT NULL COMMENT '받는 번호 해시',
  ip_key CHAR(64) NOT NULL DEFAULT '' COMMENT '접속 주소 해시',
  result VARCHAR(12) NOT NULL DEFAULT 'sending' COMMENT 'sending·sent(보내자 접수)·failed·unknown(답이 없음)·limited(횟수 제한으로 안 보냄)',
  code VARCHAR(20) NULL COMMENT '보내자 결과 코드',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_created (created_at),
  KEY idx_pay_ord (pay_ord)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='링크결제 문자 발송 기록';

SELECT IF(EXISTS(SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'pay_link_sms'),'O','X') AS `문자 기록 표`;
