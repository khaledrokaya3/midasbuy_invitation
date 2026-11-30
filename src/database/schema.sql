-- SQL Server schema for MediasBuy bot (MonsterASP.NET)
-- Batches separated by GO

IF OBJECT_ID(N'dbo.users', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.users (
    id BIGINT IDENTITY(1,1) NOT NULL PRIMARY KEY,
    telegram_id NVARCHAR(64) NOT NULL,
    username NVARCHAR(255) NULL,
    full_name NVARCHAR(512) NULL,
    balance FLOAT NOT NULL CONSTRAINT DF_users_balance DEFAULT 0,
    balance_usd FLOAT NOT NULL CONSTRAINT DF_users_balance_usd DEFAULT 0,
    balance_egp FLOAT NOT NULL CONSTRAINT DF_users_balance_egp DEFAULT 0,
    approved INT NOT NULL CONSTRAINT DF_users_approved DEFAULT 0,
    language NVARCHAR(16) NOT NULL CONSTRAINT DF_users_language DEFAULT N'en',
    infinite_links INT NOT NULL CONSTRAINT DF_users_infinite_links DEFAULT 0,
    is_vip INT NOT NULL CONSTRAINT DF_users_is_vip DEFAULT 0,
    infinite_links_until DATETIME2 NULL,
    vip_unpaid_links INT NOT NULL CONSTRAINT DF_users_vip_unpaid_links DEFAULT 0,
    vip_paid_links INT NOT NULL CONSTRAINT DF_users_vip_paid_links DEFAULT 0,
    referral_code NVARCHAR(32) NULL,
    partner_user_id BIGINT NULL,
    partner_pending_user_id BIGINT NULL,
    referral_points FLOAT NOT NULL CONSTRAINT DF_users_referral_points DEFAULT 0,
    referral_new_count INT NOT NULL CONSTRAINT DF_users_referral_new_count DEFAULT 0,
    uc_balance INT NOT NULL CONSTRAINT DF_users_uc_balance DEFAULT 0,
    auto_uc_collect INT NOT NULL CONSTRAINT DF_users_auto_uc_collect DEFAULT 0,
    telegram_unreachable INT NOT NULL CONSTRAINT DF_users_telegram_unreachable DEFAULT 0,
    created_at DATETIME2 NOT NULL CONSTRAINT DF_users_created_at DEFAULT SYSUTCDATETIME(),
    CONSTRAINT UQ_users_telegram_id UNIQUE (telegram_id),
    CONSTRAINT UQ_users_referral_code UNIQUE (referral_code),
    CONSTRAINT FK_users_partner FOREIGN KEY (partner_user_id) REFERENCES dbo.users(id),
    CONSTRAINT FK_users_partner_pending FOREIGN KEY (partner_pending_user_id) REFERENCES dbo.users(id)
  );
END
GO

IF OBJECT_ID(N'dbo.applications', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.applications (
    id BIGINT IDENTITY(1,1) NOT NULL PRIMARY KEY,
    telegram_id NVARCHAR(64) NOT NULL,
    status NVARCHAR(32) NOT NULL CONSTRAINT DF_applications_status DEFAULT N'pending',
    created_at DATETIME2 NOT NULL CONSTRAINT DF_applications_created_at DEFAULT SYSUTCDATETIME()
  );
END
GO

IF OBJECT_ID(N'dbo.accounts', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.accounts (
    id BIGINT IDENTITY(1,1) NOT NULL PRIMARY KEY,
    email NVARCHAR(320) NOT NULL,
    password NVARCHAR(512) NOT NULL,
    status NVARCHAR(32) NOT NULL CONSTRAINT DF_accounts_status DEFAULT N'active',
    usage_count INT NOT NULL CONSTRAINT DF_accounts_usage_count DEFAULT 0,
    recovery_started_at DATETIME2 NULL,
    login_fail_count INT NOT NULL CONSTRAINT DF_accounts_login_fail_count DEFAULT 0,
    visit_fail_count INT NOT NULL CONSTRAINT DF_accounts_visit_fail_count DEFAULT 0,
    session_state NVARCHAR(64) NOT NULL CONSTRAINT DF_accounts_session_state DEFAULT N'init',
    uid NVARCHAR(128) NULL,
    token NVARCHAR(MAX) NULL,
    session_token NVARCHAR(MAX) NULL,
    session_token_saved_at DATETIME2 NULL,
    session_token_expires_at DATETIME2 NULL,
    midas_appid NVARCHAR(64) NULL,
    openid NVARCHAR(128) NULL,
    player_id NVARCHAR(128) NULL,
    midas_uid NVARCHAR(128) NULL,
    pf NVARCHAR(256) NULL,
    zoneid NVARCHAR(32) NULL,
    created_at DATETIME2 NOT NULL CONSTRAINT DF_accounts_created_at DEFAULT SYSUTCDATETIME(),
    CONSTRAINT UQ_accounts_email UNIQUE (email)
  );
END
GO

IF COL_LENGTH(N'dbo.accounts', N'visit_fail_count') IS NULL
BEGIN
  ALTER TABLE dbo.accounts ADD visit_fail_count INT NOT NULL
    CONSTRAINT DF_accounts_visit_fail_count DEFAULT 0;
END
GO

IF COL_LENGTH(N'dbo.accounts', N'midas_appid') IS NULL
BEGIN
  ALTER TABLE dbo.accounts ADD midas_appid NVARCHAR(64) NULL;
END
GO
IF COL_LENGTH(N'dbo.accounts', N'openid') IS NULL
BEGIN
  ALTER TABLE dbo.accounts ADD openid NVARCHAR(128) NULL;
END
GO
IF COL_LENGTH(N'dbo.accounts', N'player_id') IS NULL
BEGIN
  ALTER TABLE dbo.accounts ADD player_id NVARCHAR(128) NULL;
END
GO
IF COL_LENGTH(N'dbo.accounts', N'midas_uid') IS NULL
BEGIN
  ALTER TABLE dbo.accounts ADD midas_uid NVARCHAR(128) NULL;
END
GO
IF COL_LENGTH(N'dbo.accounts', N'pf') IS NULL
BEGIN
  ALTER TABLE dbo.accounts ADD pf NVARCHAR(256) NULL;
END
GO
IF COL_LENGTH(N'dbo.accounts', N'zoneid') IS NULL
BEGIN
  ALTER TABLE dbo.accounts ADD zoneid NVARCHAR(32) NULL;
END
GO

IF COL_LENGTH(N'dbo.users', N'uc_balance') IS NULL
BEGIN
  ALTER TABLE dbo.users ADD uc_balance INT NOT NULL
    CONSTRAINT DF_users_uc_balance DEFAULT 0;
END
GO
IF COL_LENGTH(N'dbo.users', N'auto_uc_collect') IS NULL
BEGIN
  ALTER TABLE dbo.users ADD auto_uc_collect INT NOT NULL
    CONSTRAINT DF_users_auto_uc_collect DEFAULT 0;
END
GO
IF COL_LENGTH(N'dbo.users', N'telegram_unreachable') IS NULL
BEGIN
  ALTER TABLE dbo.users ADD telegram_unreachable INT NOT NULL
    CONSTRAINT DF_users_telegram_unreachable DEFAULT 0;
END
GO

IF COL_LENGTH(N'dbo.link_queue', N'account_name') IS NULL
BEGIN
  ALTER TABLE dbo.link_queue ADD account_name NVARCHAR(256) NULL;
END
GO
IF COL_LENGTH(N'dbo.link_queue', N'provide_openid') IS NULL
BEGIN
  ALTER TABLE dbo.link_queue ADD provide_openid NVARCHAR(128) NULL;
END
GO
IF COL_LENGTH(N'dbo.link_queue', N'customer_player_id') IS NULL
BEGIN
  ALTER TABLE dbo.link_queue ADD customer_player_id NVARCHAR(128) NULL;
END
GO
IF COL_LENGTH(N'dbo.link_queue', N'mp_help_id') IS NULL
BEGIN
  ALTER TABLE dbo.link_queue ADD mp_help_id NVARCHAR(128) NULL;
END
GO
IF COL_LENGTH(N'dbo.link_queue', N'uc_collected') IS NULL
BEGIN
  ALTER TABLE dbo.link_queue ADD uc_collected INT NOT NULL
    CONSTRAINT DF_link_queue_uc_collected DEFAULT 0;
END
GO
IF COL_LENGTH(N'dbo.link_queue', N'uc_collect_status') IS NULL
BEGIN
  ALTER TABLE dbo.link_queue ADD uc_collect_status NVARCHAR(32) NULL;
END
GO

IF OBJECT_ID(N'dbo.account_usage', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.account_usage (
    id BIGINT IDENTITY(1,1) NOT NULL PRIMARY KEY,
    account_id BIGINT NOT NULL,
    used_at DATETIME2 NOT NULL CONSTRAINT DF_account_usage_used_at DEFAULT SYSUTCDATETIME(),
    CONSTRAINT FK_account_usage_account FOREIGN KEY (account_id) REFERENCES dbo.accounts(id) ON DELETE CASCADE
  );
END
GO

IF OBJECT_ID(N'dbo.deposits', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.deposits (
    id BIGINT IDENTITY(1,1) NOT NULL PRIMARY KEY,
    user_id BIGINT NOT NULL,
    method NVARCHAR(64) NOT NULL,
    amount FLOAT NOT NULL,
    tx_id NVARCHAR(255) NULL,
    status NVARCHAR(64) NOT NULL CONSTRAINT DF_deposits_status DEFAULT N'pending',
    currency NVARCHAR(16) NOT NULL CONSTRAINT DF_deposits_currency DEFAULT N'usd',
    memo NVARCHAR(128) NULL,
    phone NVARCHAR(64) NULL,
    expires_at DATETIME2 NULL,
    invoice_msg_id BIGINT NULL,
    egp_amount FLOAT NULL,
    notif_msg_id BIGINT NULL,
    notif_chat_id NVARCHAR(64) NULL,
    created_at DATETIME2 NOT NULL CONSTRAINT DF_deposits_created_at DEFAULT SYSUTCDATETIME(),
    CONSTRAINT FK_deposits_user FOREIGN KEY (user_id) REFERENCES dbo.users(id) ON DELETE CASCADE
  );
END
GO

IF OBJECT_ID(N'dbo.link_usage', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.link_usage (
    id BIGINT IDENTITY(1,1) NOT NULL PRIMARY KEY,
    user_id BIGINT NOT NULL,
    link NVARCHAR(MAX) NOT NULL,
    status NVARCHAR(64) NULL,
    created_at DATETIME2 NOT NULL CONSTRAINT DF_link_usage_created_at DEFAULT SYSUTCDATETIME(),
    CONSTRAINT FK_link_usage_user FOREIGN KEY (user_id) REFERENCES dbo.users(id) ON DELETE CASCADE
  );
END
GO

IF OBJECT_ID(N'dbo.packages', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.packages (
    id BIGINT IDENTITY(1,1) NOT NULL PRIMARY KEY,
    name NVARCHAR(255) NOT NULL CONSTRAINT DF_packages_name DEFAULT N'',
    links_count INT NOT NULL,
    free_links INT NOT NULL CONSTRAINT DF_packages_free_links DEFAULT 0,
    price FLOAT NOT NULL,
    price_egp FLOAT NOT NULL CONSTRAINT DF_packages_price_egp DEFAULT 0,
    active INT NOT NULL CONSTRAINT DF_packages_active DEFAULT 1,
    package_type NVARCHAR(32) NOT NULL CONSTRAINT DF_packages_package_type DEFAULT N'links',
    duration_minutes INT NULL
  );
END
GO

IF OBJECT_ID(N'dbo.vip_applications', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.vip_applications (
    id BIGINT IDENTITY(1,1) NOT NULL PRIMARY KEY,
    user_id BIGINT NOT NULL,
    status NVARCHAR(32) NOT NULL CONSTRAINT DF_vip_applications_status DEFAULT N'pending',
    created_at DATETIME2 NOT NULL CONSTRAINT DF_vip_applications_created_at DEFAULT SYSUTCDATETIME(),
    resolved_at DATETIME2 NULL,
    resolved_by_telegram_id NVARCHAR(64) NULL,
    CONSTRAINT FK_vip_applications_user FOREIGN KEY (user_id) REFERENCES dbo.users(id) ON DELETE CASCADE
  );
END
GO

IF OBJECT_ID(N'dbo.user_packages', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.user_packages (
    id BIGINT IDENTITY(1,1) NOT NULL PRIMARY KEY,
    user_id BIGINT NOT NULL,
    links_count INT NOT NULL,
    remaining_links INT NOT NULL,
    purchased_at DATETIME2 NOT NULL CONSTRAINT DF_user_packages_purchased_at DEFAULT SYSUTCDATETIME(),
    CONSTRAINT UQ_user_packages_user UNIQUE (user_id),
    CONSTRAINT FK_user_packages_user FOREIGN KEY (user_id) REFERENCES dbo.users(id) ON DELETE CASCADE
  );
END
GO

IF OBJECT_ID(N'dbo.settings', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.settings (
    [key] NVARCHAR(128) NOT NULL PRIMARY KEY,
    value NVARCHAR(MAX) NULL
  );
END
GO

IF OBJECT_ID(N'dbo.vodafone_messages', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.vodafone_messages (
    id BIGINT IDENTITY(1,1) NOT NULL PRIMARY KEY,
    phone NVARCHAR(64) NOT NULL,
    amount FLOAT NOT NULL,
    reference NVARCHAR(255) NULL,
    raw_message NVARCHAR(MAX) NULL,
    status NVARCHAR(64) NOT NULL CONSTRAINT DF_vodafone_messages_status DEFAULT N'pending',
    created_at DATETIME2 NOT NULL CONSTRAINT DF_vodafone_messages_created_at DEFAULT SYSUTCDATETIME()
  );
END
GO

IF OBJECT_ID(N'dbo.free_trial', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.free_trial (
    id BIGINT IDENTITY(1,1) NOT NULL PRIMARY KEY,
    active INT NOT NULL CONSTRAINT DF_free_trial_active DEFAULT 0,
    ends_at DATETIME2 NULL
  );
END
GO

IF OBJECT_ID(N'dbo.free_trial_runs', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.free_trial_runs (
    id BIGINT IDENTITY(1,1) NOT NULL PRIMARY KEY,
    started_at DATETIME2 NOT NULL CONSTRAINT DF_free_trial_runs_started_at DEFAULT SYSUTCDATETIME(),
    ends_at DATETIME2 NULL,
    ended_at DATETIME2 NULL,
    link_limit INT NOT NULL CONSTRAINT DF_free_trial_runs_link_limit DEFAULT 0,
    ended_reason NVARCHAR(64) NULL
  );
END
GO

IF OBJECT_ID(N'dbo.link_queue', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.link_queue (
    id BIGINT IDENTITY(1,1) NOT NULL PRIMARY KEY,
    user_id BIGINT NOT NULL,
    link_url NVARCHAR(900) NOT NULL,
    status NVARCHAR(64) NOT NULL CONSTRAINT DF_link_queue_status DEFAULT N'pending',
    visits_count INT NOT NULL CONSTRAINT DF_link_queue_visits_count DEFAULT 0,
    required_visits INT NOT NULL CONSTRAINT DF_link_queue_required_visits DEFAULT 0,
    completed_visits INT NOT NULL CONSTRAINT DF_link_queue_completed_visits DEFAULT 0,
    remaining_visits INT NOT NULL CONSTRAINT DF_link_queue_remaining_visits DEFAULT 0,
    target_visits INT NOT NULL CONSTRAINT DF_link_queue_target_visits DEFAULT 15,
    verified_account_ids NVARCHAR(MAX) NOT NULL CONSTRAINT DF_link_queue_verified_account_ids DEFAULT N'[]',
    decrement_applied INT NOT NULL CONSTRAINT DF_link_queue_decrement_applied DEFAULT 0,
    review_of_queue_id BIGINT NULL,
    verification_timestamp DATETIME2 NULL,
    verification_source NVARCHAR(128) NULL,
    help_expire_time BIGINT NULL,
    skip_decrement INT NOT NULL CONSTRAINT DF_link_queue_skip_decrement DEFAULT 0,
    free_trial_link INT NOT NULL CONSTRAINT DF_link_queue_free_trial_link DEFAULT 0,
    free_trial_run_id BIGINT NULL,
    chat_id BIGINT NULL,
    message_id BIGINT NULL,
    account_name NVARCHAR(256) NULL,
    provide_openid NVARCHAR(128) NULL,
    customer_player_id NVARCHAR(128) NULL,
    mp_help_id NVARCHAR(128) NULL,
    uc_collected INT NOT NULL CONSTRAINT DF_link_queue_uc_collected DEFAULT 0,
    uc_collect_status NVARCHAR(32) NULL,
    created_at DATETIME2 NOT NULL CONSTRAINT DF_link_queue_created_at DEFAULT SYSUTCDATETIME(),
    completed_at DATETIME2 NULL,
    CONSTRAINT FK_link_queue_user FOREIGN KEY (user_id) REFERENCES dbo.users(id) ON DELETE CASCADE
  );
END
GO

IF OBJECT_ID(N'dbo.link_fetch_queue', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.link_fetch_queue (
    id BIGINT IDENTITY(1,1) NOT NULL PRIMARY KEY,
    user_id BIGINT NOT NULL,
    player_id NVARCHAR(128) NOT NULL,
    status NVARCHAR(64) NOT NULL CONSTRAINT DF_link_fetch_queue_status DEFAULT N'pending',
    fail_reason NVARCHAR(128) NULL,
    fetched_link_url NVARCHAR(900) NULL,
    link_queue_id BIGINT NULL,
    charac_name NVARCHAR(256) NULL,
    skip_decrement INT NOT NULL CONSTRAINT DF_link_fetch_queue_skip_decrement DEFAULT 0,
    chat_id BIGINT NULL,
    message_id BIGINT NULL,
    created_at DATETIME2 NOT NULL CONSTRAINT DF_link_fetch_queue_created_at DEFAULT SYSUTCDATETIME(),
    started_at DATETIME2 NULL,
    completed_at DATETIME2 NULL,
    CONSTRAINT FK_link_fetch_queue_user FOREIGN KEY (user_id) REFERENCES dbo.users(id) ON DELETE CASCADE
  );
END
GO

IF OBJECT_ID(N'dbo.link_usage_detailed', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.link_usage_detailed (
    id BIGINT IDENTITY(1,1) NOT NULL PRIMARY KEY,
    user_id BIGINT NOT NULL,
    queue_id BIGINT NOT NULL,
    link_url NVARCHAR(900) NOT NULL,
    status NVARCHAR(64) NOT NULL CONSTRAINT DF_link_usage_detailed_status DEFAULT N'pending',
    total_visits_needed INT NOT NULL CONSTRAINT DF_lud_total_visits_needed DEFAULT 0,
    visits_completed INT NOT NULL CONSTRAINT DF_lud_visits_completed DEFAULT 0,
    visits_failed INT NOT NULL CONSTRAINT DF_lud_visits_failed DEFAULT 0,
    required_visits INT NOT NULL CONSTRAINT DF_lud_required_visits DEFAULT 0,
    completed_visits INT NOT NULL CONSTRAINT DF_lud_completed_visits DEFAULT 0,
    remaining_visits INT NOT NULL CONSTRAINT DF_lud_remaining_visits DEFAULT 0,
    verification_timestamp DATETIME2 NULL,
    verification_source NVARCHAR(128) NULL,
    help_expire_time BIGINT NULL,
    error_message NVARCHAR(MAX) NULL,
    started_at DATETIME2 NULL,
    completed_at DATETIME2 NULL,
    created_at DATETIME2 NOT NULL CONSTRAINT DF_lud_created_at DEFAULT SYSUTCDATETIME(),
    CONSTRAINT FK_lud_user FOREIGN KEY (user_id) REFERENCES dbo.users(id) ON DELETE CASCADE,
    CONSTRAINT FK_lud_queue FOREIGN KEY (queue_id) REFERENCES dbo.link_queue(id) ON DELETE NO ACTION
  );
END
GO

IF OBJECT_ID(N'dbo.purchase_records', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.purchase_records (
    id BIGINT IDENTITY(1,1) NOT NULL PRIMARY KEY,
    user_id BIGINT NOT NULL,
    package_id BIGINT NOT NULL,
    links_purchased INT NOT NULL,
    package_price FLOAT NOT NULL,
    balance_usd_before FLOAT NOT NULL,
    balance_usd_after FLOAT NOT NULL,
    balance_egp_before FLOAT NULL,
    balance_egp_after FLOAT NULL,
    status NVARCHAR(64) NOT NULL CONSTRAINT DF_purchase_records_status DEFAULT N'completed',
    refund_reason NVARCHAR(MAX) NULL,
    refund_amount FLOAT NULL,
    refund_date DATETIME2 NULL,
    created_at DATETIME2 NOT NULL CONSTRAINT DF_purchase_records_created_at DEFAULT SYSUTCDATETIME(),
    CONSTRAINT FK_purchase_records_user FOREIGN KEY (user_id) REFERENCES dbo.users(id) ON DELETE CASCADE,
    CONSTRAINT FK_purchase_records_package FOREIGN KEY (package_id) REFERENCES dbo.packages(id)
  );
END
GO

IF OBJECT_ID(N'dbo.balance_history', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.balance_history (
    id BIGINT IDENTITY(1,1) NOT NULL PRIMARY KEY,
    user_id BIGINT NOT NULL,
    action_type NVARCHAR(64) NOT NULL,
    action_id NVARCHAR(128) NULL,
    amount_usd FLOAT NOT NULL,
    amount_egp FLOAT NULL,
    balance_usd_before FLOAT NOT NULL,
    balance_usd_after FLOAT NOT NULL,
    balance_egp_before FLOAT NULL,
    balance_egp_after FLOAT NULL,
    admin_id BIGINT NULL,
    admin_note NVARCHAR(MAX) NULL,
    created_at DATETIME2 NOT NULL CONSTRAINT DF_balance_history_created_at DEFAULT SYSUTCDATETIME(),
    CONSTRAINT FK_balance_history_user FOREIGN KEY (user_id) REFERENCES dbo.users(id) ON DELETE CASCADE
  );
END
GO

IF OBJECT_ID(N'dbo.invitation_events', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.invitation_events (
    id BIGINT IDENTITY(1,1) NOT NULL PRIMARY KEY,
    invitee_user_id BIGINT NOT NULL,
    inviter_user_id BIGINT NOT NULL,
    status NVARCHAR(32) NOT NULL CONSTRAINT DF_invitation_events_status DEFAULT N'pending',
    created_at DATETIME2 NOT NULL CONSTRAINT DF_invitation_events_created_at DEFAULT SYSUTCDATETIME(),
    activated_at DATETIME2 NULL,
    CONSTRAINT UQ_invitation_events_invitee UNIQUE (invitee_user_id),
    CONSTRAINT FK_invitation_events_invitee FOREIGN KEY (invitee_user_id) REFERENCES dbo.users(id) ON DELETE NO ACTION,
    CONSTRAINT FK_invitation_events_inviter FOREIGN KEY (inviter_user_id) REFERENCES dbo.users(id) ON DELETE NO ACTION
  );
END
GO

IF OBJECT_ID(N'dbo.referral_rewards', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.referral_rewards (
    id BIGINT IDENTITY(1,1) NOT NULL PRIMARY KEY,
    user_id BIGINT NOT NULL,
    reward_type NVARCHAR(64) NOT NULL,
    links_awarded INT NOT NULL,
    meta_json NVARCHAR(MAX) NULL,
    created_at DATETIME2 NOT NULL CONSTRAINT DF_referral_rewards_created_at DEFAULT SYSUTCDATETIME(),
    CONSTRAINT FK_referral_rewards_user FOREIGN KEY (user_id) REFERENCES dbo.users(id) ON DELETE CASCADE
  );
END
GO

IF OBJECT_ID(N'dbo.referral_point_ledger', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.referral_point_ledger (
    id BIGINT IDENTITY(1,1) NOT NULL PRIMARY KEY,
    referrer_user_id BIGINT NOT NULL,
    source_user_id BIGINT NOT NULL,
    purchase_record_id BIGINT NULL,
    egp_amount FLOAT NOT NULL CONSTRAINT DF_rpl_egp_amount DEFAULT 0,
    usd_amount FLOAT NOT NULL CONSTRAINT DF_rpl_usd_amount DEFAULT 0,
    points_added FLOAT NOT NULL,
    created_at DATETIME2 NOT NULL CONSTRAINT DF_rpl_created_at DEFAULT SYSUTCDATETIME(),
    CONSTRAINT FK_rpl_referrer FOREIGN KEY (referrer_user_id) REFERENCES dbo.users(id) ON DELETE NO ACTION,
    CONSTRAINT FK_rpl_source FOREIGN KEY (source_user_id) REFERENCES dbo.users(id) ON DELETE NO ACTION,
    CONSTRAINT FK_rpl_purchase FOREIGN KEY (purchase_record_id) REFERENCES dbo.purchase_records(id)
  );
END
GO

IF OBJECT_ID(N'dbo.gearup_packages', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.gearup_packages (
    id BIGINT IDENTITY(1,1) NOT NULL PRIMARY KEY,
    name NVARCHAR(255) NOT NULL,
    price_usd FLOAT NOT NULL,
    price_egp FLOAT NOT NULL,
    active INT NOT NULL CONSTRAINT DF_gearup_packages_active DEFAULT 1,
    package_version INT NOT NULL CONSTRAINT DF_gearup_packages_version DEFAULT 1,
    created_at DATETIME2 NOT NULL CONSTRAINT DF_gearup_packages_created_at DEFAULT SYSUTCDATETIME(),
    updated_at DATETIME2 NOT NULL CONSTRAINT DF_gearup_packages_updated_at DEFAULT SYSUTCDATETIME()
  );
END
GO

IF OBJECT_ID(N'dbo.gearup_purchases', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.gearup_purchases (
    id BIGINT IDENTITY(1,1) NOT NULL PRIMARY KEY,
    user_id BIGINT NOT NULL,
    package_id BIGINT NOT NULL,
    quantity INT NOT NULL,
    currency NVARCHAR(16) NOT NULL,
    unit_price FLOAT NOT NULL,
    total_price FLOAT NOT NULL,
    balance_usd_before FLOAT NOT NULL,
    balance_usd_after FLOAT NOT NULL,
    balance_egp_before FLOAT NOT NULL,
    balance_egp_after FLOAT NOT NULL,
    status NVARCHAR(64) NOT NULL CONSTRAINT DF_gearup_purchases_status DEFAULT N'completed',
    created_at DATETIME2 NOT NULL CONSTRAINT DF_gearup_purchases_created_at DEFAULT SYSUTCDATETIME(),
    CONSTRAINT FK_gearup_purchases_user FOREIGN KEY (user_id) REFERENCES dbo.users(id) ON DELETE CASCADE,
    CONSTRAINT FK_gearup_purchases_package FOREIGN KEY (package_id) REFERENCES dbo.gearup_packages(id)
  );
END
GO

IF OBJECT_ID(N'dbo.gearup_pins', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.gearup_pins (
    id BIGINT IDENTITY(1,1) NOT NULL PRIMARY KEY,
    package_id BIGINT NOT NULL,
    pin_encrypted NVARCHAR(MAX) NOT NULL,
    pin_hash NVARCHAR(128) NOT NULL,
    status NVARCHAR(32) NOT NULL CONSTRAINT DF_gearup_pins_status DEFAULT N'available',
    created_at DATETIME2 NOT NULL CONSTRAINT DF_gearup_pins_created_at DEFAULT SYSUTCDATETIME(),
    sold_at DATETIME2 NULL,
    removed_at DATETIME2 NULL,
    purchase_id BIGINT NULL,
    acquisition_cost_usd DECIMAL(18,4) NULL,
    import_batch_id NVARCHAR(128) NULL,
    origin NVARCHAR(16) NULL,
    import_status NVARCHAR(32) NOT NULL CONSTRAINT DF_gearup_pins_import_status DEFAULT N'active',
    manual_claim_operation_id NVARCHAR(128) NULL,
    manual_claim_order_id NVARCHAR(128) NULL,
    restored_at DATETIME2 NULL,
    CONSTRAINT UQ_gearup_pins_hash UNIQUE (pin_hash),
    CONSTRAINT FK_gearup_pins_package FOREIGN KEY (package_id) REFERENCES dbo.gearup_packages(id) ON DELETE CASCADE,
    CONSTRAINT FK_gearup_pins_purchase FOREIGN KEY (purchase_id) REFERENCES dbo.gearup_purchases(id)
  );
END
GO

IF OBJECT_ID(N'dbo.integration_events', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.integration_events (
    id BIGINT IDENTITY(1,1) NOT NULL PRIMARY KEY,
    event_kind NVARCHAR(40) NOT NULL,
    source_id NVARCHAR(128) NOT NULL,
    currency NVARCHAR(8) NOT NULL,
    amount DECIMAL(18,4) NOT NULL,
    package_id BIGINT NULL,
    quantity INT NULL,
    completed_at DATETIME2(7) NOT NULL,
    CONSTRAINT UQ_integration_events_source UNIQUE (event_kind, source_id),
    CONSTRAINT CK_integration_events_kind CHECK (event_kind IN (N'DepositCredited', N'GearUpPurchased', N'LinkPurchased')),
    CONSTRAINT CK_integration_events_currency CHECK (currency IN (N'USD', N'EGP')),
    CONSTRAINT CK_integration_events_amount CHECK (amount >= 0),
    CONSTRAINT CK_integration_events_purchase_fields CHECK (
      (event_kind = N'DepositCredited' AND package_id IS NULL AND quantity IS NULL)
      OR (event_kind = N'GearUpPurchased' AND package_id IS NOT NULL AND quantity IS NOT NULL AND quantity > 0)
      OR (event_kind = N'LinkPurchased' AND package_id IS NOT NULL AND quantity IS NOT NULL AND quantity >= 0)
    )
  );
END
GO

IF OBJECT_ID(N'dbo.integration_contract', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.integration_contract (
    component NVARCHAR(32) NOT NULL PRIMARY KEY,
    version INT NOT NULL,
    ready BIT NOT NULL
  );
END
GO

IF OBJECT_ID(N'dbo.gearup_operation_results', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.gearup_operation_results (
    operation_id NVARCHAR(128) NOT NULL PRIMARY KEY,
    operation_kind NVARCHAR(40) NOT NULL,
    result_json NVARCHAR(MAX) NOT NULL,
    created_at DATETIME2(7) NOT NULL CONSTRAINT DF_gearup_operation_results_created_at DEFAULT SYSUTCDATETIME()
  );
END
GO

IF OBJECT_ID(N'dbo.gearup_admin_events', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.gearup_admin_events (
    id BIGINT IDENTITY(1,1) NOT NULL PRIMARY KEY,
    operation_id NVARCHAR(128) NOT NULL,
    event_kind NVARCHAR(40) NOT NULL,
    source_id NVARCHAR(128) NOT NULL,
    package_id BIGINT NULL,
    package_name NVARCHAR(255) NULL,
    price_usd DECIMAL(18,4) NULL,
    price_egp DECIMAL(18,4) NULL,
    accepted_pin_ids_json NVARCHAR(MAX) NULL,
    accepted_quantity INT NULL,
    acquisition_cost_usd DECIMAL(18,4) NULL,
    accepted_total_usd DECIMAL(18,4) NULL,
    created_at DATETIME2(7) NOT NULL,
    CONSTRAINT UQ_gearup_admin_events_operation UNIQUE (operation_id),
    CONSTRAINT UQ_gearup_admin_events_source UNIQUE (event_kind, source_id)
  );
END
GO

IF NOT EXISTS (SELECT 1 FROM sys.check_constraints WHERE name = N'CK_gearup_pins_origin')
  ALTER TABLE dbo.gearup_pins ADD CONSTRAINT CK_gearup_pins_origin CHECK (origin IS NULL OR origin IN (N'BotAdmin', N'MoneyTracker'));
GO
IF NOT EXISTS (SELECT 1 FROM sys.check_constraints WHERE name = N'CK_gearup_pins_import_status')
  ALTER TABLE dbo.gearup_pins ADD CONSTRAINT CK_gearup_pins_import_status CHECK (import_status IN (N'active', N'pending_expense'));
GO
IF NOT EXISTS (SELECT 1 FROM sys.check_constraints WHERE name = N'CK_gearup_pins_acquisition_cost')
  ALTER TABLE dbo.gearup_pins ADD CONSTRAINT CK_gearup_pins_acquisition_cost CHECK (acquisition_cost_usd IS NULL OR acquisition_cost_usd > 0);
GO

-- Indexes
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_users_telegram_id' AND object_id = OBJECT_ID(N'dbo.users'))
  CREATE INDEX idx_users_telegram_id ON dbo.users(telegram_id);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_users_approved' AND object_id = OBJECT_ID(N'dbo.users'))
  CREATE INDEX idx_users_approved ON dbo.users(approved);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_users_partner' AND object_id = OBJECT_ID(N'dbo.users'))
  CREATE INDEX idx_users_partner ON dbo.users(partner_user_id);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_accounts_session_token_expires' AND object_id = OBJECT_ID(N'dbo.accounts'))
  CREATE INDEX idx_accounts_session_token_expires ON dbo.accounts(session_token_expires_at) WHERE session_token IS NOT NULL;
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_accounts_email' AND object_id = OBJECT_ID(N'dbo.accounts'))
  CREATE INDEX idx_accounts_email ON dbo.accounts(email);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_accounts_status' AND object_id = OBJECT_ID(N'dbo.accounts'))
  CREATE INDEX idx_accounts_status ON dbo.accounts(status);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_accounts_login_pick' AND object_id = OBJECT_ID(N'dbo.accounts'))
  CREATE INDEX idx_accounts_login_pick ON dbo.accounts(status, usage_count DESC, login_fail_count, id);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_accounts_status_usage' AND object_id = OBJECT_ID(N'dbo.accounts'))
  CREATE INDEX idx_accounts_status_usage ON dbo.accounts(status, usage_count);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_account_usage_account' AND object_id = OBJECT_ID(N'dbo.account_usage'))
  CREATE INDEX idx_account_usage_account ON dbo.account_usage(account_id, used_at);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_deposits_user' AND object_id = OBJECT_ID(N'dbo.deposits'))
  CREATE INDEX idx_deposits_user ON dbo.deposits(user_id);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_deposits_method_status' AND object_id = OBJECT_ID(N'dbo.deposits'))
  CREATE INDEX idx_deposits_method_status ON dbo.deposits(method, status);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_deposits_one_active_per_user' AND object_id = OBJECT_ID(N'dbo.deposits'))
  CREATE UNIQUE INDEX idx_deposits_one_active_per_user ON dbo.deposits(user_id) WHERE status IN (N'pending', N'pending_review', N'processing_confirm');
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_link_usage_user' AND object_id = OBJECT_ID(N'dbo.link_usage'))
  CREATE INDEX idx_link_usage_user ON dbo.link_usage(user_id);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_user_packages_user' AND object_id = OBJECT_ID(N'dbo.user_packages'))
  CREATE INDEX idx_user_packages_user ON dbo.user_packages(user_id);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_vodafone_phone' AND object_id = OBJECT_ID(N'dbo.vodafone_messages'))
  CREATE INDEX idx_vodafone_phone ON dbo.vodafone_messages(phone, status);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_link_queue_user' AND object_id = OBJECT_ID(N'dbo.link_queue'))
  CREATE INDEX idx_link_queue_user ON dbo.link_queue(user_id);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_link_queue_status' AND object_id = OBJECT_ID(N'dbo.link_queue'))
  CREATE INDEX idx_link_queue_status ON dbo.link_queue(status);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_link_queue_url_status' AND object_id = OBJECT_ID(N'dbo.link_queue'))
  CREATE INDEX idx_link_queue_url_status ON dbo.link_queue(link_url, status);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_link_fetch_queue_user' AND object_id = OBJECT_ID(N'dbo.link_fetch_queue'))
  CREATE INDEX idx_link_fetch_queue_user ON dbo.link_fetch_queue(user_id);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_link_fetch_queue_status_created' AND object_id = OBJECT_ID(N'dbo.link_fetch_queue'))
  CREATE INDEX idx_link_fetch_queue_status_created ON dbo.link_fetch_queue(status, created_at);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_link_usage_detailed_user' AND object_id = OBJECT_ID(N'dbo.link_usage_detailed'))
  CREATE INDEX idx_link_usage_detailed_user ON dbo.link_usage_detailed(user_id);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_link_usage_detailed_status' AND object_id = OBJECT_ID(N'dbo.link_usage_detailed'))
  CREATE INDEX idx_link_usage_detailed_status ON dbo.link_usage_detailed(status);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_link_usage_detailed_created' AND object_id = OBJECT_ID(N'dbo.link_usage_detailed'))
  CREATE INDEX idx_link_usage_detailed_created ON dbo.link_usage_detailed(created_at);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_link_usage_detailed_queue' AND object_id = OBJECT_ID(N'dbo.link_usage_detailed'))
  CREATE INDEX idx_link_usage_detailed_queue ON dbo.link_usage_detailed(queue_id);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_purchase_records_user' AND object_id = OBJECT_ID(N'dbo.purchase_records'))
  CREATE INDEX idx_purchase_records_user ON dbo.purchase_records(user_id);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_purchase_records_status' AND object_id = OBJECT_ID(N'dbo.purchase_records'))
  CREATE INDEX idx_purchase_records_status ON dbo.purchase_records(status);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_purchase_records_created' AND object_id = OBJECT_ID(N'dbo.purchase_records'))
  CREATE INDEX idx_purchase_records_created ON dbo.purchase_records(created_at);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_balance_history_user' AND object_id = OBJECT_ID(N'dbo.balance_history'))
  CREATE INDEX idx_balance_history_user ON dbo.balance_history(user_id);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_balance_history_action' AND object_id = OBJECT_ID(N'dbo.balance_history'))
  CREATE INDEX idx_balance_history_action ON dbo.balance_history(action_type);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_balance_history_created' AND object_id = OBJECT_ID(N'dbo.balance_history'))
  CREATE INDEX idx_balance_history_created ON dbo.balance_history(created_at);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_balance_history_unique_action' AND object_id = OBJECT_ID(N'dbo.balance_history'))
  CREATE UNIQUE INDEX idx_balance_history_unique_action ON dbo.balance_history(user_id, action_type, action_id) WHERE action_id IS NOT NULL;
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_invitation_events_inviter' AND object_id = OBJECT_ID(N'dbo.invitation_events'))
  CREATE INDEX idx_invitation_events_inviter ON dbo.invitation_events(inviter_user_id);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_invitation_events_status' AND object_id = OBJECT_ID(N'dbo.invitation_events'))
  CREATE INDEX idx_invitation_events_status ON dbo.invitation_events(status);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_referral_rewards_user' AND object_id = OBJECT_ID(N'dbo.referral_rewards'))
  CREATE INDEX idx_referral_rewards_user ON dbo.referral_rewards(user_id);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_referral_point_ledger_referrer' AND object_id = OBJECT_ID(N'dbo.referral_point_ledger'))
  CREATE INDEX idx_referral_point_ledger_referrer ON dbo.referral_point_ledger(referrer_user_id);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_referral_point_ledger_purchase' AND object_id = OBJECT_ID(N'dbo.referral_point_ledger'))
  CREATE UNIQUE INDEX idx_referral_point_ledger_purchase ON dbo.referral_point_ledger(purchase_record_id) WHERE purchase_record_id IS NOT NULL;
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_gearup_packages_active' AND object_id = OBJECT_ID(N'dbo.gearup_packages'))
  CREATE INDEX idx_gearup_packages_active ON dbo.gearup_packages(active);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_gearup_pins_package_status' AND object_id = OBJECT_ID(N'dbo.gearup_pins'))
  CREATE INDEX idx_gearup_pins_package_status ON dbo.gearup_pins(package_id, status);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_gearup_pins_hash' AND object_id = OBJECT_ID(N'dbo.gearup_pins'))
  CREATE INDEX idx_gearup_pins_hash ON dbo.gearup_pins(pin_hash);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_gearup_purchases_user' AND object_id = OBJECT_ID(N'dbo.gearup_purchases'))
  CREATE INDEX idx_gearup_purchases_user ON dbo.gearup_purchases(user_id);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_integration_events_id' AND object_id = OBJECT_ID(N'dbo.integration_events'))
  CREATE INDEX idx_integration_events_id ON dbo.integration_events(id);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_gearup_admin_events_id' AND object_id = OBJECT_ID(N'dbo.gearup_admin_events'))
  CREATE INDEX idx_gearup_admin_events_id ON dbo.gearup_admin_events(id);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_vip_applications_user' AND object_id = OBJECT_ID(N'dbo.vip_applications'))
  CREATE INDEX idx_vip_applications_user ON dbo.vip_applications(user_id);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_vip_applications_status' AND object_id = OBJECT_ID(N'dbo.vip_applications'))
  CREATE INDEX idx_vip_applications_status ON dbo.vip_applications(status);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_users_is_vip' AND object_id = OBJECT_ID(N'dbo.users'))
  CREATE INDEX idx_users_is_vip ON dbo.users(is_vip);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_packages_type_active' AND object_id = OBJECT_ID(N'dbo.packages'))
  CREATE INDEX idx_packages_type_active ON dbo.packages(package_type, active);
GO

-- Seed data: the bot reads these rows on startup, so a database created from
-- this file alone must contain them.

IF NOT EXISTS (SELECT 1 FROM dbo.packages)
BEGIN
  INSERT INTO dbo.packages (name, links_count, price, active) VALUES
    (N'Starter', 5, 5.0, 1),
    (N'Standard', 50, 20.0, 1),
    (N'Premium', 100, 40.0, 1);
END
GO

INSERT INTO dbo.settings ([key], value)
SELECT d.[key], d.value
FROM (VALUES
  (N'binance_id', N''),
  (N'bybit_id', N''),
  (N'trc20_address', N''),
  (N'bep20_address', N''),
  (N'vodafone_number', N''),
  (N'welcome_text', N'Welcome to our MediasBuy Bot! Send links to be visited by our network.'),
  (N'binance_api_key', N'not_set'),
  (N'binance_api_secret', N'not_set'),
  (N'bybit_api_key', N'not_set'),
  (N'bybit_api_secret', N'not_set'),
  (N'price_per_link_egp', N'50'),
  (N'free_trial_enabled', N'0'),
  (N'free_trial_expiry', N''),
  (N'free_trial_started_at', N''),
  (N'free_trial_links', N'1'),
  (N'contact_admin_username', N''),
  (N'price_per_link_usd', N'1'),
  (N'maintina', N'off')
) AS d([key], value)
WHERE NOT EXISTS (SELECT 1 FROM dbo.settings s WHERE s.[key] = d.[key]);
GO
