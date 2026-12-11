-- ============================================================================
-- 가맹점 새 주문 알림톡
-- 날짜: 2026-12-11  (사장님: "지금 만들어 둬, 본사만 켤 수 있게")
--
-- 결제가 확정되면 그 몰이 정한 휴대폰으로 카카오 알림톡(보내자)을 보낸다. utils.js/alimtalk.js
--   · alimtalk_settings : 몰마다 켜기·받을 번호. 지금은 본사(마스터) 화면에서만 바꾼다.
--   · alimtalk_logs     : 보낸 기록. 결제 하나당 한 줄(UNIQUE) — 확정 경로가 여럿이어도 두 번 안 나가게.
--                         과금(충전형·정산형 미정)도 이 기록의 sent 건수로 센다.
--
-- 안전성: 새 테이블 둘을 만든다. 기존 테이블·데이터는 건드리지 않는다.
-- 코드는 이 테이블이 없어도 결제를 막지 않는다(알림만 나가지 않는다).
-- ▶ 여러 번 돌려도 안전하다(이미 있으면 건너뜀).
-- ============================================================================
CREATE TABLE IF NOT EXISTS alimtalk_settings (
  brand_id      INT NOT NULL                      COMMENT '몰',
  new_order_on  TINYINT(1) NOT NULL DEFAULT 0     COMMENT '새 주문 알림 켜짐(기본 꺼짐)',
  phones        VARCHAR(100) NOT NULL DEFAULT ''  COMMENT '받을 휴대폰(숫자만, 쉼표로, 최대 3개)',
  updated_by    INT NULL                          COMMENT '마지막으로 바꾼 관리자',
  created_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (brand_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='몰별 알림톡 설정';

CREATE TABLE IF NOT EXISTS alimtalk_logs (
  id           INT UNSIGNED NOT NULL AUTO_INCREMENT,
  brand_id     INT NOT NULL                       COMMENT '몰',
  kind         VARCHAR(20) NOT NULL               COMMENT 'new_order = 새 주문, test = 시험 발송',
  ref          VARCHAR(64) NOT NULL               COMMENT '새 주문: T<주문id> 또는 G<묶음번호>, 시험: test-<시각>',
  trans_id     INT NULL                           COMMENT '주문(묶음이면 첫 주문)',
  recv_count   INT NOT NULL DEFAULT 0             COMMENT '받는 번호 수(건수 = 과금 단위)',
  receivers    VARCHAR(100) NOT NULL DEFAULT ''   COMMENT '받은 번호(가맹점 휴대폰)',
  message      TEXT NULL                          COMMENT '보낸 글',
  status       VARCHAR(10) NOT NULL DEFAULT 'pending' COMMENT 'pending · sent(보내자 접수) · failed',
  result_code  INT NULL                           COMMENT '보내자 응답 code(100 = 접수)',
  result_msg   VARCHAR(255) NULL                  COMMENT '보내자 응답 메시지',
  attempts     INT NOT NULL DEFAULT 0,
  created_by   INT NULL                           COMMENT '시험 발송을 누른 관리자',
  created_at   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_alimtalk_once (brand_id, kind, ref),
  KEY idx_brand_id (brand_id, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='알림톡 보낸 기록';

SELECT
  IF(EXISTS(SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'alimtalk_settings'),'O','X') AS `alimtalk_settings`,
  IF(EXISTS(SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'alimtalk_logs'),'O','X') AS `alimtalk_logs`;
