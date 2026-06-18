import { Stack, StackProps, CfnOutput } from 'aws-cdk-lib';
import { Construct } from 'constructs';
import {
  Effect,
  PolicyStatement,
  Role,
  ServicePrincipal,
} from 'aws-cdk-lib/aws-iam';
import {
  UserPool,
  UserPoolClient,
  CfnUserPoolGroup,
} from 'aws-cdk-lib/aws-cognito';
import {
  Runtime,
  RuntimeNetworkConfiguration,
  ProtocolType,
  AgentRuntimeArtifact,
  RuntimeAuthorizerConfiguration,
  RuntimeCustomClaim,
  CustomClaimOperator,
} from '@aws-cdk/aws-bedrock-agentcore-alpha';
import { CfnWorkGroup } from 'aws-cdk-lib/aws-athena';
import * as path from 'path';
import { SUPPORTED_CACHE_FIELDS } from '@generative-ai-use-cases/common';

export interface DepartmentRuntimeStackProps extends StackProps {
  readonly userPoolId: string;
  readonly userPoolClientId: string;
  readonly env_suffix: string;
  readonly dataAccessRequestSnsTopicArn?: string;
}

export class DepartmentRuntimeStack extends Stack {
  public readonly dataAnalysisRuntimeArn: string;

  constructor(
    scope: Construct,
    id: string,
    props: DepartmentRuntimeStackProps
  ) {
    super(scope, id, props);

    const region = this.region;
    const accountId = this.account;
    const {
      userPoolId,
      userPoolClientId,
      env_suffix,
      dataAccessRequestSnsTopicArn,
    } = props;

    const userPool = UserPool.fromUserPoolId(this, 'UserPool', userPoolId);
    const userPoolClient = UserPoolClient.fromUserPoolClientId(
      this,
      'UserPoolClient',
      userPoolClientId
    );

    // Cognito Groups
    new CfnUserPoolGroup(this, 'TaxAnalystsGroup', {
      userPoolId,
      groupName: 'tax-analysts',
    });
    new CfnUserPoolGroup(this, 'WelfareAnalystsGroup', {
      userPoolId,
      groupName: 'welfare-analysts',
    });

    // Shared bucket ARNs
    const taxBucketArn = `arn:aws:s3:::tax-data-${accountId}-${region}`;
    const welfareBucketArn = `arn:aws:s3:::welfare-data-${accountId}-${region}`;
    const resultsBucketArn = `arn:aws:s3:::athena-query-results-${accountId}-${region}`;
    const resultsBucketName = `athena-query-results-${accountId}-${region}`;

    // Single shared workgroup
    const workgroup = new CfnWorkGroup(this, 'DataAnalysisWorkGroup', {
      name: 'data-analysis-workgroup',
      state: 'ENABLED',
      workGroupConfiguration: {
        enforceWorkGroupConfiguration: false,
        resultConfiguration: {
          outputLocation: `s3://${resultsBucketName}/results/`,
        },
      },
    });

    // Execution role with access to all department data
    const role = new Role(this, 'DataAnalysisRuntimeRole', {
      assumedBy: new ServicePrincipal('bedrock-agentcore.amazonaws.com', {
        conditions: {
          StringEquals: { 'aws:SourceAccount': accountId },
          ArnLike: {
            'aws:SourceArn': `arn:aws:bedrock-agentcore:${region}:${accountId}:*`,
          },
        },
      }),
    });

    // Bedrock model invocation
    role.addToPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: [
          'bedrock:InvokeModel',
          'bedrock:InvokeModelWithResponseStream',
        ],
        resources: ['*'],
      })
    );

    // Catalog reference (Glue + Athena metadata)
    role.addToPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: [
          'glue:GetDatabase',
          'glue:GetDatabases',
          'glue:GetTable',
          'glue:GetTables',
          'glue:GetPartition',
          'glue:GetPartitions',
          'glue:SearchTables',
          'athena:GetDataCatalog',
          'athena:ListDataCatalogs',
          'athena:GetDatabase',
          'athena:ListDatabases',
          'athena:GetTableMetadata',
          'athena:ListTableMetadata',
          'athena:GetWorkGroup',
          'athena:ListWorkGroups',
          'sts:GetCallerIdentity',
        ],
        resources: ['*'],
      })
    );

    // Athena query execution - all workgroups
    role.addToPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: [
          'athena:StartQueryExecution',
          'athena:StopQueryExecution',
          'athena:GetQueryExecution',
          'athena:GetQueryResults',
          'athena:BatchGetQueryExecution',
          'athena:ListQueryExecutions',
          'athena:GetQueryRuntimeStatistics',
        ],
        resources: [
          `arn:aws:athena:${region}:${accountId}:workgroup/data-analysis-workgroup`,
        ],
      })
    );

    // S3: all department data buckets (read)
    role.addToPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ['s3:GetObject', 's3:ListBucket', 's3:GetBucketLocation'],
        resources: [
          taxBucketArn,
          `${taxBucketArn}/*`,
          welfareBucketArn,
          `${welfareBucketArn}/*`,
        ],
      })
    );

    // S3: query results bucket (full access for dynamic output location)
    role.addToPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: [
          's3:GetObject',
          's3:PutObject',
          's3:AbortMultipartUpload',
          's3:ListBucket',
          's3:GetBucketLocation',
        ],
        resources: [resultsBucketArn, `${resultsBucketArn}/*`],
      })
    );

    // SNS: data access request notification
    if (dataAccessRequestSnsTopicArn) {
      role.addToPolicy(
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ['sns:Publish'],
          resources: [dataAccessRequestSnsTopicArn],
        })
      );
    }

    // DataAnalysisRuntime - single runtime for all departments
    const dataAnalysisRuntime = new Runtime(this, 'DataAnalysisRuntime', {
      runtimeName: `GenUDataAnalysisRuntime${env_suffix}`,
      agentRuntimeArtifact: AgentRuntimeArtifact.fromAsset(
        path.join(__dirname, '../lambda-python/generic-agent-core-runtime')
      ),
      executionRole: role,
      networkConfiguration: RuntimeNetworkConfiguration.usingPublicNetwork(),
      protocolConfiguration: ProtocolType.HTTP,
      environmentVariables: {
        MCP_CONFIG_PATH: '/var/task/mcp-configs/data-analysis/mcp.json',
        SUPPORTED_CACHE_FIELDS: JSON.stringify(SUPPORTED_CACHE_FIELDS),
        ATHENA_WORKGROUP: 'data-analysis-workgroup',
        ...(dataAccessRequestSnsTopicArn && {
          DATA_ACCESS_REQUEST_SNS_TOPIC_ARN: dataAccessRequestSnsTopicArn,
        }),
      },
      authorizerConfiguration: RuntimeAuthorizerConfiguration.usingCognito(
        userPool,
        [userPoolClient],
        undefined,
        undefined,
        [
          // User must belong to at least one data group (OR condition)
          RuntimeCustomClaim.withStringArrayValue(
            'cognito:groups',
            ['tax-analysts', 'welfare-analysts'],
            CustomClaimOperator.CONTAINS_ANY
          ),
        ]
      ),
      requestHeaderConfiguration: {
        allowlistedHeaders: ['Authorization'],
      },
    });
    dataAnalysisRuntime.node.addDependency(workgroup);

    this.dataAnalysisRuntimeArn = dataAnalysisRuntime.agentRuntimeArn;

    new CfnOutput(this, 'DataAnalysisRuntimeArn', {
      value: this.dataAnalysisRuntimeArn,
    });
  }
}
