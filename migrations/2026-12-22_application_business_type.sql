-- ============================================================================
-- 가맹점 신청서에 업종 칸
-- 날짜: 2026-12-22  (가맹점 피드백: 신청 화면에 업종도 적게, 신청 메일에도 나오게)
--
-- merchant_applications.business_type 한 칸만 더한다. 기존 신청은 빈 값('').
-- 안전성: 칸 추가뿐, 기존 데이터는 건드리지 않는다. 테이블이 작아 잠금은 잠깐이다.
-- ▶ 여러 번 돌려도 안전하다(이미 있으면 건너뜀).
-- ▶ 백엔드 배포보다 먼저 돌릴 것(코드가 이 칸에 저장한다).
-- ============================================================================
SET SESSION lock_wait_timeout = 5;

SET @has := (SELECT COUNT(*) FROM information_schema.COLUMNS
             WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'merchant_applications' AND COLUMN_NAME = 'business_type');
SET @sql := IF(@has = 0,
  "ALTER TABLE merchant_applications ADD COLUMN business_type VARCHAR(60) NOT NULL DEFAULT '' COMMENT '업종(신청자가 적은 글)' AFTER mail_order_number",
  'SELECT 1');
PREPARE st FROM @sql; EXECUTE st; DEALLOCATE PREPARE st;
