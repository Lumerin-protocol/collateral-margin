################################
# LOCAL VARIABLES 
################################
locals {
  # Short product code used in resource names. Bounded by AWS limits
  # (ALB <= 32 chars, Target Group <= 32 chars).
  shortname                  = "col-mar"
  log_group_name             = "bedrock-${local.shortname}-${substr(var.account_shortname, 8, 3)}"
  cloudwatch_event_retention = 90

  titanio_net_ecr  = "343351459450.dkr.ecr.us-east-1.amazonaws.com"
  titanio_role_arn = "arn:aws:iam::${var.account_number}:role/system/bedrock-foundation-role"

  # Cluster lookup target. The derivatives-marketplace repo provisions
  # this cluster (resource aws_ecs_cluster.derivatives_marketplace).
  # If that resource ever moves or renames, update this single line.
  derivatives_ecs_cluster_name = "ecs-derivatives-marketplace-${substr(var.account_shortname, 8, 3)}"

  ################################
  # GITHUB ACTIONS CI/CD
  ################################
  # Name-only form (older repos). Transferred repos default to immutable
  # subjects (`org@id/repo@id`) — see github_org_repo_oidc. Trust both so
  # toggling GitHub's "use_immutable_subject" does not break
  # AssumeRoleWithWebIdentity.
  # NOTE: Case-sensitive! Must match GitHub exactly.
  github_org_repo = "hashpower-io/collateral-margin"

  # From GET /repos/hashpower-io/collateral-margin/actions/oidc/customization/sub
  #   use_immutable_subject=true
  #   sub_claim_prefix=repo:hashpower-io@360758335/collateral-margin@1226386620
  github_org_repo_oidc = "hashpower-io@360758335/collateral-margin@1226386620"

  github_org_repo_trust = [
    local.github_org_repo_oidc,
    local.github_org_repo,
  ]

  # DEV uses a list to allow both dev and cicd/* branches; STG/PRD use single-item lists.
  github_branch_filter = var.account_lifecycle == "dev" ? [
    "ref:refs/heads/dev",
    "ref:refs/heads/cicd/*",
    "environment:dev"
    ] : (
    var.account_lifecycle == "stg" ? ["ref:refs/heads/stg", "environment:stg"] : ["ref:refs/heads/main", "environment:main"]
  )

  ################################
  # DOMAIN CONSTRUCTION (from Route53 data lookups)
  ################################
  # Public zone for this env: hashpower.exchange (lmn) or {dev,stg}.hashpower.exchange.
  domain_zone_name = local.hp_dns["exc"].name
}
