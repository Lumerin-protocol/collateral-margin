variable "create_core" {
  description = "Decide whether or not to create the core resources (GitHub Actions IAM role)"
  type        = bool
  default     = false
}

################################################################################
# UNIFIED MARGIN KEEPER - SCAFFOLDING ONLY
################################################################################
# Single ECS service for coordinated perps + futures liquidation (replaces
# derivatives-marketplace svc-perps-keeper-*). Public runtime config is owned
# by deploy-keeper.yml from config/<env>.env. The liquidator key, Alchemy key,
# and webhook secret are injected from Secrets Manager.
################################################################################

variable "keeper_service" {
  description = "Unified collateral-margin keeper ECS service scaffolding"
  type = object({
    create          = bool
    task_worker_qty = number
    cnt_port        = number
    task_cpu        = number
    task_ram        = number
  })
  default = {
    create          = false
    task_worker_qty = 1
    cnt_port        = 3000
    task_cpu        = 256
    task_ram        = 512
  }
}

################################################################################
# Common Account Variables
################################################################################
variable "account_shortname" { description = "Code describing customer and lifecycle. E.g., titanio-dev, titanio-stg, titanio-lmn" }
variable "account_lifecycle" {
  description = "environment lifecycle: 'dev', 'stg', 'prd' (lmn uses 'prd')"
  type        = string
}
variable "account_number" {}
variable "default_region" {}
variable "region_shortname" {
  description = "Region 4 character shortname"
  default     = "use1"
}
variable "vpc_index" {}
variable "devops_keypair" {}
variable "titanio_net_edge_vpn" {}
variable "protect_environment" {}
variable "ecs_task_role_arn" {}
variable "default_tags" {
  description = "Default tag values common across all resources in this account."
  type        = map(string)
}
variable "foundation_tags" {
  description = "Default Tags for Bedrock Foundation resources"
  type        = map(string)
}
variable "provider_profile" {
  description = "AWS profile name used by the default provider"
}

################################################################################
# Secrets Manager (gitignored secret.auto.tfvars — never commit values)
################################################################################
# Same shape in 02-dev and 04-lmn:
#   alchemy_api_key         = "..."
#   liquidator_private_key  = "0x..."
#   webhook_secret          = ""   # optional; keeper WEBHOOK_SECRET

variable "alchemy_api_key" {
  description = "Alchemy API key injected into the keeper"
  type        = string
  sensitive   = true
}

variable "bitcoin_rpc_url" {
  description = "Bitcoin JSON-RPC URL for the vault monitor's halving countdown and SPV relay delay (Alchemy bitcoin-mainnet). Empty composes it from alchemy_api_key"
  type        = string
  sensitive   = true
  default     = ""
}

variable "liquidator_private_key" {
  description = "Keeper signer. Injected as LIQUIDATOR_PRIVATE_KEY"
  type        = string
  sensitive   = true
}

variable "webhook_secret" {
  description = "Optional keeper WEBHOOK_SECRET. Empty string injects an empty value."
  type        = string
  sensitive   = true
  default     = ""
}

################################################################################
# INSURANCE-FUND DEBT MONITOR
################################################################################
# Reads the vault subgraph and one USDC balanceOf at the subgraph block.
# notifications_enabled gates alarm actions so the dashboard can be applied
# and watched before paging is turned on. Warning alarms publish to
# dev_alerts_topic_name (Slack). Critical alarms publish there as well, except
# on prd, where they publish to devops_alerts_topic_name (phone). Thresholds
# are percentages of the on-chain cap, so changing the cap does not require an apply.

variable "vault_monitoring" {
  description = "Insurance-fund debt monitor (subgraph + one balanceOf). Addresses and the subgraph URL are vault_env, read from config/<env>.env."
  type = object({
    create                   = bool
    notifications_enabled    = bool
    rate_minutes             = number
    debt_util_warn_pct       = number
    debt_util_crit_pct       = number
    max_subgraph_age_minutes = number
    oracle_metric_namespace  = string
    dev_alerts_topic_name    = string
    devops_alerts_topic_name = string
    # Market maker (MM_ADDRESS). The futures count mirrors the MM's
    # marketSelection; the position thresholds should sit below the
    # maxPositionNotionalUsd caps in market-maker/configs/portfolio.<env>.yml.
    mm_futures_markets           = number
    mm_min_eth                   = number
    mm_util_warn_pct             = number
    mm_perps_position_warn_usd   = number
    mm_futures_position_warn_usd = number
    # Book mid vs mark. Normal is a few bps; the perps quoter can skew up to
    # about 50 bps, so past that the quotes are stale rather than skewed.
    book_drift_warn_bps = number
    # Protocol backstop: gross exposure at the mark that warns, and the
    # mark-to-market loss (positive USD) that pages.
    backstop_notional_warn_usd = number
    backstop_loss_crit_usd     = number
  })
  default = {
    create                       = false
    notifications_enabled        = false
    rate_minutes                 = 5
    debt_util_warn_pct           = 50
    debt_util_crit_pct           = 80
    max_subgraph_age_minutes     = 15
    oracle_metric_namespace      = ""
    dev_alerts_topic_name        = ""
    devops_alerts_topic_name     = ""
    mm_futures_markets           = 3
    mm_min_eth                   = 0.05
    mm_util_warn_pct             = 70
    mm_perps_position_warn_usd   = 1000
    mm_futures_position_warn_usd = 1000
    book_drift_warn_bps          = 100
    backstop_notional_warn_usd   = 1000
    backstop_loss_crit_usd       = 500
  }
}

variable "vault_env" {
  description = "Vault monitor addresses and subgraph URLs from config/dev.env or config/prd.env (VAULT_ADDRESS, FUTURES_ADDRESS, PERPS_ADDRESS, MM_ADDRESS, VAULT_SUBGRAPH_URL, POINTS_SUBGRAPH_URL, FUTURES_SUBGRAPH_URL, DERIVATIVES_SUBGRAPH_URL, HASHPRICE_ORACLE_SUBGRAPH_URL). All required; the Lambda does not validate its environment."
  type = object({
    subgraph_url             = string
    points_subgraph_url      = string
    futures_subgraph_url     = string
    derivatives_subgraph_url = string
    oracles_subgraph_url     = string
    vault_address            = string
    futures_address          = string
    perps_address            = string
    mm_address               = string
  })
  validation {
    condition     = alltrue([for value in values(var.vault_env) : value != ""])
    error_message = "Every vault_env value must be set in config/<env>.env."
  }
}

variable "vault_mon_dir" {
  description = "Absolute path to the vault monitor package (monitor/), zipped as-is after a prod install. Set by public-config.hcl."
  type        = string
}
