-- ============================================================================
-- 상품후기 ⑤ 후기 쓸 수 있는 사람 3단계 + 받은 분 후기 + 나중 구매 확인 + 숨긴 시각
-- 날짜: 2026-12-02  (사장님 결정: 가맹점이 「구매자+선물받은 분」(기본)·「누구나」 중 고름)
--
-- write_via    어느 길로 썼나. NULL = 구매자 경로(회원 주문내역·비회원 주문조회)와 예전 후기,
--              'recipient' = 받은 분(송장번호+받은 분 휴대폰), 'open' = 누구나 쓰기(③, 주문 없이 회원이 씀)
-- verified_via 누구나 쓰기 후기를 나중에 구매 확인한 경로: 'member' | 'guest' | 'recipient'
-- verified_at  나중에 구매 확인한 시각(관리자 화면 「작성 후 확인됨」)
-- hidden_at    숨긴 시각(전자상거래법 제21조의4 — 숨김도 삭제로 보므로 작성자에게 알리는 화면이 이 값을 쓴다)
--
-- 「구매 확인」 = order_id 가 있는 후기. 칸을 따로 두지 않는다.
-- 코드 배포 전에 돌려도 안전하다(칸만 추가, 기존 행은 NULL). 두 번 돌려도 안전하다.
-- 이 칸들이 없으면 서버는 받은 분 후기·누구나 쓰기를 '준비 중'으로 막는다(기존 구매자 후기는 영향 없음).
-- ============================================================================

SET SESSION lock_wait_timeout = 5;

SET @has := (SELECT COUNT(*) FROM information_schema.COLUMNS
              WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='product_reviews' AND COLUMN_NAME='write_via');
SET @sql := IF(@has = 0,
  'ALTER TABLE product_reviews
     ADD COLUMN write_via VARCHAR(10) NULL DEFAULT NULL COMMENT ''작성 경로: NULL=구매자, recipient=받은 분, open=누구나'',
     ADD COLUMN verified_via VARCHAR(10) NULL DEFAULT NULL COMMENT ''누구나 쓰기 후기의 나중 구매 확인 경로: member|guest|recipient'',
     ADD COLUMN verified_at DATETIME NULL DEFAULT NULL COMMENT ''나중 구매 확인 시각'',
     ADD COLUMN hidden_at DATETIME NULL DEFAULT NULL COMMENT ''숨긴 시각''',
  'SELECT ''write_via 이미 있음 — 건너뜀'' AS 안내');
PREPARE st FROM @sql; EXECUTE st; DEALLOCATE PREPARE st;

-- 확인 -----------------------------------------------------------------------
SELECT COLUMN_NAME AS 칸, COLUMN_TYPE AS 형, IS_NULLABLE AS 빈값허용
  FROM information_schema.COLUMNS
 WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='product_reviews'
   AND COLUMN_NAME IN ('write_via','verified_via','verified_at','hidden_at','order_id','trans_id');

-- 되돌리기(필요할 때만) ---------------------------------------------------------
-- ALTER TABLE product_reviews DROP COLUMN write_via, DROP COLUMN verified_via, DROP COLUMN verified_at, DROP COLUMN hidden_at;
