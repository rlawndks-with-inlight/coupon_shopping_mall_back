-- ============================================================================
-- 링크결제 — 손님이 주문서에서 「링크결제」를 고르면 결제 주소를 준다
-- 날짜: 2026-12-23
--
-- forspay_payment_links : 우리 주문과 포스페이 결제링크를 잇는 기록. 링크 하나에 한 줄.
--   pay_ord   우리 결제 번호(transactions.ord_num, 여러 곳 배송이면 pay_group)
--   link_ord  포스페이 쪽 주문번호(FPLINK…) — 결제 통지·거래 조회·환불이 이 번호로 온다
--   parent_link_id  결제 실패 뒤 포스페이가 자동으로 만든 링크면 실패한 링크의 id
--   링크 주소(url)는 저장하지 않는다 — 가진 사람은 누구나 결제할 수 있는 값이다.
-- transactions.pay_link_ord : 링크로 결제가 확정된 주문의 포스페이 주문번호. 그 밖의 주문은 NULL.
--
-- 안전성: 새 표 하나 + MySQL 8 ALGORITHM=INSTANT 로 칸만 덧붙인다(표 복사·잠금 없음).
-- 글자 정렬은 ord_num 과 같게 맞춘다 — 다르면 비교할 때 Illegal mix of collations 가 난다(2026-11-20 pay_group 때 겪음).
-- ⚠ hasColumn 은 「없음」을 프로세스 내내 기억한다 — 백엔드 재시작보다 먼저 돌릴 것.
-- ▶ 여러 번 돌려도 안전하다(이미 있으면 건너뜀).
-- ============================================================================
SET @주문번호정렬 := (SELECT COLLATION_NAME FROM INFORMATION_SCHEMA.COLUMNS
                       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'transactions' AND COLUMN_NAME = 'ord_num');

SET @sql := CONCAT('CREATE TABLE IF NOT EXISTS forspay_payment_links (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  brand_id INT NOT NULL,
  pay_ord VARCHAR(100) CHARACTER SET utf8mb4 COLLATE ', @주문번호정렬, ' NOT NULL COMMENT ''우리 결제 번호(ord_num 또는 pay_group)'',
  link_id BIGINT NOT NULL COMMENT ''포스페이 링크 id'',
  link_ord VARCHAR(64) CHARACTER SET utf8mb4 COLLATE ', @주문번호정렬, ' NOT NULL COMMENT ''포스페이 주문번호(FPLINK…)'',
  parent_link_id BIGINT NULL COMMENT ''결제 실패 뒤 자동으로 만들어진 링크면 앞 링크 id'',
  attempt_no TINYINT NOT NULL DEFAULT 1,
  amount INT NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT ''created'',
  cancel_reason VARCHAR(40) NULL,
  expires_at DATETIME NULL,
  opened_at DATETIME NULL,
  paid_at DATETIME NULL,
  checked_at DATETIME NULL COMMENT ''포스페이에 마지막으로 물어본 시각'',
  closed_at DATETIME NULL COMMENT ''끝난 상태(만료·취소)를 안 시각'',
  final_checked TINYINT NOT NULL DEFAULT 0 COMMENT ''닫힌 뒤 한 번 더 확인했는가'',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_link_ord (link_ord),
  KEY idx_pay_ord (pay_ord),
  KEY idx_status (status, checked_at),
  KEY idx_brand_status (brand_id, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT=''포스페이 결제링크''');
PREPARE 문 FROM @sql; EXECUTE 문; DEALLOCATE PREPARE 문;

SET @있음 := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
               WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'transactions' AND COLUMN_NAME = 'pay_link_ord');
SET @sql := IF(@있음 = 0,
  CONCAT('ALTER TABLE transactions ADD COLUMN pay_link_ord VARCHAR(64) CHARACTER SET utf8mb4 COLLATE ', @주문번호정렬,
         ' NULL COMMENT ''링크결제로 결제된 포스페이 주문번호'', ALGORITHM=INSTANT'),
  'SELECT ''pay_link_ord 이미 있음'' AS 결과');
PREPARE 문 FROM @sql; EXECUTE 문; DEALLOCATE PREPARE 문;

SELECT IF(EXISTS(SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'forspay_payment_links'),'O','X') AS `링크 표`,
       IF(EXISTS(SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'transactions' AND COLUMN_NAME = 'pay_link_ord'),'O','X') AS `pay_link_ord 칸`;
