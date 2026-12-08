################################################################################
# GITHUB ACTIONS IAM ROLE AND POLICIES
################################################################################
# Bare-minimum IAM for deploy-keeper.yml:
#   - register new ECS task definitions
#   - update ECS services to point at the new revisions
#   - PassRole the existing bedrock-foundation-role into ECS tasks
#
# Public runtime config is baked into each task-def revision by the workflow
# from config/<env>.env. Private keys are not. CI may DescribeSecret so it
# can write valueFrom ARNs; GetSecretValue stays on bedrock-foundation-role.
#
# OIDC provider bootstrap (run once per account if not already present):
#   aws iam create-open-id-connect-provider \
#     --url https://token.actions.githubusercontent.com \
#     --client-id-list sts.amazonaws.com \
#     --thumbprint-list 6938fd4d98bab03faadb97b34396831e3780aea1 1b511abead59c6ce207077c0bf0e0043b1382612 \
#     --profile titanio-<env>
################################################################################

data "aws_iam_openid_connect_provider" "github" {
  provider = aws.use1
  url      = "https://token.actions.githubusercontent.com"
}

################################################################################
# IAM ROLE FOR GITHUB ACTIONS
################################################################################

resource "aws_iam_role" "github_actions_collateral_margin" {
  count    = var.create_core ? 1 : 0
  provider = aws.use1
  name     = "github-actions-${local.shortname}-v1-${substr(var.account_shortname, 8, 3)}"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Principal = {
          Federated = data.aws_iam_openid_connect_provider.github.arn
        }
        Action = "sts:AssumeRoleWithWebIdentity"
        Condition = {
          StringEquals = {
            "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"
          }
          StringLike = {
            "token.actions.githubusercontent.com:sub" = flatten([
              for repo in local.github_org_repo_trust : [
                for branch_filter in local.github_branch_filter :
                "repo:${repo}:${branch_filter}"
              ]
            ])
          }
        }
      }
    ]
  })

  tags = merge(var.default_tags, var.foundation_tags, {
    Name       = "GitHub Actions - Collateral Margin"
    Capability = "CI/CD"
  })
}

################################################################################
# ECS UPDATE POLICY - Unified margin keeper service
################################################################################

resource "aws_iam_role_policy" "github_ecs_update_keeper" {
  count    = var.create_core && var.keeper_service.create ? 1 : 0
  provider = aws.use1
  name     = "ecs-update-${local.shortname}-keeper"
  role     = aws_iam_role.github_actions_collateral_margin[count.index].id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "UpdateKeeperECSService"
        Effect = "Allow"
        Action = [
          "ecs:UpdateService",
          "ecs:DescribeServices"
        ]
        Resource = [
          aws_ecs_service.keeper_use1[count.index].id
        ]
      },
      {
        Sid    = "TaskDefinitionOperations"
        Effect = "Allow"
        Action = [
          "ecs:DescribeTaskDefinition",
          "ecs:RegisterTaskDefinition"
        ]
        Resource = "*"
      },
      {
        Sid    = "PassRoleToECS"
        Effect = "Allow"
        Action = "iam:PassRole"
        Resource = [
          var.ecs_task_role_arn,
          local.titanio_role_arn
        ]
        Condition = {
          StringEquals = {
            "iam:PassedToService" = "ecs-tasks.amazonaws.com"
          }
        }
      },
      {
        Sid    = "ReadECSCluster"
        Effect = "Allow"
        Action = [
          "ecs:ListServices",
          "ecs:DescribeClusters"
        ]
        Resource = "*"
      },
      {
        Sid    = "DescribeKeeperSecret"
        Effect = "Allow"
        Action = [
          "secretsmanager:DescribeSecret"
        ]
        Resource = [
          aws_secretsmanager_secret.keeper[0].arn
        ]
      }
    ]
  })
}
