-- ============================================================================
-- 관리자 「결제 링크 보내기」 — 쇼핑몰 주문 없이 가맹점이 금액을 적어 보내는 결제 링크
-- 날짜: 2026-12-28
--
-- merchant_pay_links : 보낸 링크 한 건에 한 줄. 결제·환불 금액도 여기 있다(주문 transactions 와 섞지 않는다).
--   포스페이 쪽 링크 기록은 forspay_payment_links 를 같이 쓴다. pay_ord = 'MLINK' + 이 표의 id 로 잇는다.
--   링크 주소(url)는 저장하지 않는다 — 가진 사람은 누구나 결제할 수 있는 값이다.
--   손님 이름·휴대폰·메일은 다른 표와 같이 암호화해서 넣는다(utils.js/pii.js). 휴대폰과 메일이 둘 다 비었으면 링크만 띄운 것.
-- merchant_pay_link_refunds : 환불 한 번에 한 줄(누가·얼마·왜).
--
-- 안전성: 새 표 둘뿐이다. 기존 표는 건드리지 않는다.
-- ⚠ hasColumn 은 「없음」을 프로세스 내내 기억한다 — 백엔드 재시작보다 먼저 돌릴 것.
-- ▶ 여러 번 돌려도 안전하다(이미 있으면 건너뜀).
-- ============================================================================
CREATE TABLE IF NOT EXISTS merchant_pay_links (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  brand_id INT NOT NULL,
  req_key VARCHAR(40) NOT NULL COMMENT '화면이 붙인 요청 번호 — 같은 요청이 두 번 와도 링크는 하나',
  root_id INT UNSIGNED NULL COMMENT '다시 보낸 것이면 처음 보낸 줄의 id',
  amount INT NOT NULL,
  item_name VARCHAR(100) NOT NULL,
  buyer_name VARCHAR(500) NULL COMMENT '암호화',
  phone VARCHAR(255) NULL COMMENT '암호화. 문자로 보낸 번호',
  email VARCHAR(500) NULL COMMENT '암호화. 메일로 보낸 주소',
  memo TEXT NULL COMMENT '암호화. 가맹점만 보는 메모(배송지 등)',
  minutes INT NOT NULL COMMENT '결제 기한(분)',
  made TINYINT NOT NULL DEFAULT 0 COMMENT '1 = 링크가 만들어짐. 0 은 만드는 중(목록에 안 보임)',
  sms VARCHAR(12) NULL COMMENT '문자 결과: sent·failed·unknown·limited·off, 안 보냈으면 NULL',
  mail VARCHAR(12) NULL COMMENT '메일 결과: sent·failed·unknown·off, 안 보냈으면 NULL',
  link_ord VARCHAR(64) NULL COMMENT '결제된 포스페이 주문번호(FPLINK…). 환불에 쓴다',
  trx_id VARCHAR(100) NULL,
  appr_num VARCHAR(50) NULL,
  paid_at DATETIME NULL,
  refund_amount INT NOT NULL DEFAULT 0 COMMENT '지금까지 환불한 금액',
  created_by INT NULL COMMENT '보낸 관리자',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_req (brand_id, req_key),
  KEY idx_brand (brand_id, id),
  KEY idx_brand_paid (brand_id, paid_at),
  KEY idx_root (root_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='관리자가 보낸 결제 링크';

CREATE TABLE IF NOT EXISTS merchant_pay_link_refunds (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  pay_link_id INT UNSIGNED NOT NULL,
  brand_id INT NOT NULL,
  amount INT NOT NULL,
  reason VARCHAR(100) NOT NULL DEFAULT '',
  result VARCHAR(10) NOT NULL DEFAULT 'pending' COMMENT 'pending·done·failed·unknown(답을 못 받음)·outside(포스페이에서 직접 환불)',
  message VARCHAR(255) NULL,
  created_by INT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_link (pay_link_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='관리자 결제 링크 환불 기록';

SELECT IF(EXISTS(SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'merchant_pay_links'),'O','X') AS `링크 표`,
       IF(EXISTS(SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'merchant_pay_link_refunds'),'O','X') AS `환불 표`;
