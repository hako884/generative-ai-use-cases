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
} from '@aws-cdk/aws-bedrock-agentcore-alpha';
import { CfnWorkGroup } from 'aws-cdk-lib/aws-athena';
import * as path from 'path';
import { SUPPORTED_CACHE_FIELDS } from '@generative-ai-use-cases/common';

export interface DepartmentRuntimeStackProps extends StackProps {
  readonly userPoolId: string;
  readonly userPoolClientId: string;
  readonly env_suffix: string;
}

export class DepartmentRuntimeStack extends Stack {
  public readonly taxRuntimeArn: string;
  public readonly welfareRuntimeArn: string;

  constructor(
    scope: Construct,
    id: string,
    props: DepartmentRuntimeStackProps
  ) {
    super(scope, id, props);

    const region = this.region;
    const accountId = this.account;
    const { userPoolId, userPoolClientId, env_suffix } = props;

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

    // Athena Workgroups
    const taxWorkgroup = new CfnWorkGroup(this, 'TaxWorkGroup', {
      name: 'tax-workgroup',
      state: 'ENABLED',
      workGroupConfiguration: {
        enforceWorkGroupConfiguration: true,
        resultConfiguration: {
          outputLocation: `s3://${resultsBucketName}/tax/`,
        },
      },
    });

    const welfareWorkgroup = new CfnWorkGroup(this, 'WelfareWorkGroup', {
      name: 'welfare-workgroup',
      state: 'ENABLED',
      workGroupConfiguration: {
        enforceWorkGroupConfiguration: true,
        resultConfiguration: {
          outputLocation: `s3://${resultsBucketName}/welfare/`,
        },
      },
    });

    // Tax Runtime
    const taxRole = this.createExecutionRole('Tax', {
      dataBucketArn: taxBucketArn,
      resultsBucketArn,
      resultsPrefix: 'tax',
      workgroupName: 'tax-workgroup',
      glueDatabaseName: 'tax_db',
      region,
      accountId,
    });

    const taxRuntime = new Runtime(this, 'TaxDataRuntime', {
      runtimeName: `GenUTaxDataRuntime${env_suffix}`,
      agentRuntimeArtifact: AgentRuntimeArtifact.fromAsset(
        path.join(__dirname, '../lambda-python/generic-agent-core-runtime')
      ),
      executionRole: taxRole,
      networkConfiguration: RuntimeNetworkConfiguration.usingPublicNetwork(),
      protocolConfiguration: ProtocolType.HTTP,
      environmentVariables: {
        MCP_CONFIG_PATH: '/var/task/mcp-configs/tax/mcp.json',
        SUPPORTED_CACHE_FIELDS: JSON.stringify(SUPPORTED_CACHE_FIELDS),
        ATHENA_WORKGROUP: 'tax-workgroup',
      },
      authorizerConfiguration: RuntimeAuthorizerConfiguration.usingCognito(
        userPool,
        [userPoolClient],
        undefined,
        undefined,
        [
          RuntimeCustomClaim.withStringArrayValue('cognito:groups', [
            'tax-analysts',
          ]),
        ]
      ),
      requestHeaderConfiguration: {
        allowlistedHeaders: ['Authorization'],
      },
    });
    taxRuntime.node.addDependency(taxWorkgroup);

    // Welfare Runtime
    const welfareRole = this.createExecutionRole('Welfare', {
      dataBucketArn: welfareBucketArn,
      resultsBucketArn,
      resultsPrefix: 'welfare',
      workgroupName: 'welfare-workgroup',
      glueDatabaseName: 'welfare_db',
      region,
      accountId,
    });

    const welfareRuntime = new Runtime(this, 'WelfareDataRuntime', {
      runtimeName: `GenUWelfareDataRuntime${env_suffix}`,
      agentRuntimeArtifact: AgentRuntimeArtifact.fromAsset(
        path.join(__dirname, '../lambda-python/generic-agent-core-runtime')
      ),
      executionRole: welfareRole,
      networkConfiguration: RuntimeNetworkConfiguration.usingPublicNetwork(),
      protocolConfiguration: ProtocolType.HTTP,
      environmentVariables: {
        MCP_CONFIG_PATH: '/var/task/mcp-configs/welfare/mcp.json',
        SUPPORTED_CACHE_FIELDS: JSON.stringify(SUPPORTED_CACHE_FIELDS),
        ATHENA_WORKGROUP: 'welfare-workgroup',
      },
      authorizerConfiguration: RuntimeAuthorizerConfiguration.usingCognito(
        userPool,
        [userPoolClient],
        undefined,
        undefined,
        [
          RuntimeCustomClaim.withStringArrayValue('cognito:groups', [
            'welfare-analysts',
          ]),
        ]
      ),
      requestHeaderConfiguration: {
        allowlistedHeaders: ['Authorization'],
      },
    });
    welfareRuntime.node.addDependency(welfareWorkgroup);

    this.taxRuntimeArn = taxRuntime.agentRuntimeArn;
    this.welfareRuntimeArn = welfareRuntime.agentRuntimeArn;

    new CfnOutput(this, 'TaxDataRuntimeArn', { value: this.taxRuntimeArn });
    new CfnOutput(this, 'WelfareDataRuntimeArn', {
      value: this.welfareRuntimeArn,
    });
  }

  private createExecutionRole(
    name: string,
    opts: {
      dataBucketArn: string;
      resultsBucketArn: string;
      resultsPrefix: string;
      workgroupName: string;
      glueDatabaseName: string;
      region: string;
      accountId: string;
    }
  ): Role {
    const role = new Role(this, `${name}RuntimeRole`, {
      assumedBy: new ServicePrincipal('bedrock-agentcore.amazonaws.com', {
        conditions: {
          StringEquals: { 'aws:SourceAccount': opts.accountId },
          ArnLike: {
            'aws:SourceArn': `arn:aws:bedrock-agentcore:${opts.region}:${opts.accountId}:*`,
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

    // Catalog reference (Glue + Athena metadata) - all databases visible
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

    // Athena query execution - restricted to department workgroup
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
          `arn:aws:athena:${opts.region}:${opts.accountId}:workgroup/${opts.workgroupName}`,
        ],
      })
    );

    // S3: department data bucket (read)
    role.addToPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ['s3:GetObject', 's3:ListBucket', 's3:GetBucketLocation'],
        resources: [opts.dataBucketArn, `${opts.dataBucketArn}/*`],
      })
    );

    // S3: query results bucket - restricted to department prefix
    role.addToPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ['s3:GetObject', 's3:PutObject', 's3:AbortMultipartUpload'],
        resources: [`${opts.resultsBucketArn}/${opts.resultsPrefix}/*`],
      })
    );
    role.addToPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ['s3:ListBucket', 's3:GetBucketLocation'],
        resources: [opts.resultsBucketArn],
      })
    );

    return role;
  }
}
