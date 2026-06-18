import { Construct } from 'constructs';
import {
  Effect,
  PolicyStatement,
  Role,
  ServicePrincipal,
} from 'aws-cdk-lib/aws-iam';
import { Stack, RemovalPolicy, Tags } from 'aws-cdk-lib';
import {
  Bucket,
  BlockPublicAccess,
  BucketEncryption,
} from 'aws-cdk-lib/aws-s3';
import { Subnet, Vpc, SecurityGroup, IVpc, ISubnet } from 'aws-cdk-lib/aws-ec2';
import {
  Runtime,
  RuntimeNetworkConfiguration,
  ProtocolType,
  AgentRuntimeArtifact,
} from '@aws-cdk/aws-bedrock-agentcore-alpha';
import { Topic } from 'aws-cdk-lib/aws-sns';
import { EmailSubscription } from 'aws-cdk-lib/aws-sns-subscriptions';
import { BucketInfo } from 'generative-ai-use-cases';
import * as path from 'path';
import { SUPPORTED_CACHE_FIELDS } from '@generative-ai-use-cases/common';

export interface AgentCoreRuntimeConfig {
  name: string;
  instructions?: string;
  memorySize?: number;
  customRuntimeConfig?: Record<string, unknown>;
  dockerPath?: string; // Docker file path of AgentCore Runtime
  networkMode?: string; // PUBLIC
  serverProtocol?: string; // HTTP, MCP
  environmentVariables?: Record<string, string>;
}

export interface GenericAgentCoreProps {
  env: string;
  createGenericRuntime?: boolean;
  createAgentBuilderRuntime?: boolean;
  isAgentCoreNetworkPrivate?: boolean;
  agentCoreVpcId?: string | null;
  agentCoreSubnetIds?: string[] | null;
  gatewayArns?: string[];
  dataAccessRequestNotificationEmail?: string;
}

interface RuntimeResources {
  genericRuntime?: Runtime;
  agentBuilderRuntime?: Runtime;
  role: Role;
}

export class GenericAgentCore extends Construct {
  private readonly _fileBucket: Bucket;
  private readonly _dataAccessRequestTopic?: Topic;
  private readonly genericRuntimeConfig: AgentCoreRuntimeConfig;
  private readonly agentBuilderRuntimeConfig: AgentCoreRuntimeConfig;
  private readonly resources: RuntimeResources;
  private readonly gatewayArns?: string[];

  // Security Group ID that requires manual cleanup after AgentCore Runtime deletion
  // Used for CloudFormation Output to remind users of manual cleanup tasks
  public readonly retainedSecurityGroupId?: string;

  constructor(scope: Construct, id: string, props: GenericAgentCoreProps) {
    super(scope, id);

    const {
      env,
      createGenericRuntime = false,
      createAgentBuilderRuntime = false,
      isAgentCoreNetworkPrivate = false,
      agentCoreVpcId = null,
      agentCoreSubnetIds = null,
      gatewayArns,
      dataAccessRequestNotificationEmail,
    } = props;

    this.gatewayArns = gatewayArns;

    // Create SNS topic for data access request notifications
    let snsTopicArn: string | undefined;
    if (dataAccessRequestNotificationEmail) {
      const topic = new Topic(this, 'DataAccessRequestTopic', {
        displayName: 'Data Access Request Notifications',
      });
      topic.addSubscription(
        new EmailSubscription(dataAccessRequestNotificationEmail)
      );
      this._dataAccessRequestTopic = topic;
      snsTopicArn = topic.topicArn;
    }

    // Create bucket first
    this._fileBucket = this.createFileBucket();

    // Load configurations
    const configs = this.loadConfigurations(
      env,
      this._fileBucket.bucketName,
      snsTopicArn
    );
    this.genericRuntimeConfig = configs.generic;
    this.agentBuilderRuntimeConfig = configs.agentBuilder;

    // Create security group if VPC mode
    let securityGroup: SecurityGroup | undefined;
    let vpc: IVpc | undefined;
    let subnets: ISubnet[] | undefined;

    if (isAgentCoreNetworkPrivate && agentCoreVpcId && agentCoreSubnetIds) {
      vpc = Vpc.fromLookup(this, 'AgentCoreVpc', { vpcId: agentCoreVpcId });
      subnets = agentCoreSubnetIds.map((subnetId, index) =>
        Subnet.fromSubnetId(this, `AgentCoreSubnet${index}`, subnetId)
      );
      securityGroup = new SecurityGroup(this, 'AgentCoreSecurityGroup', {
        vpc,
        description: 'Security group for AgentCore Runtime',
        allowAllOutbound: true,
      });

      // Add tags for manual cleanup identification
      Tags.of(securityGroup).add('ManualCleanupRequired', 'true');
      Tags.of(securityGroup).add(
        'CleanupReason',
        'AgentCore-Managed-ENI-Dependency'
      );
      Tags.of(securityGroup).add('CreatedBy', env ? `GenU-${env}` : 'GenU');

      // Retain security group to prevent deletion errors when changing PRIVATE->PUBLIC or removing AgentCore
      // AgentCore Runtime creates managed ENIs that reference this security group
      // CloudFormation cannot delete the SG while managed ENIs are using it (even though they're not manually deletable)
      // The managed ENIs are automatically cleaned up after AgentCore Runtime deletion, but with a time delay
      // Therefore, this SG must be retained and manually deleted after the managed ENIs are cleaned up
      //
      // Note: Custom Resource with ENI monitoring could solve this, but deletion can take up to 1 hour
      // Since security groups incur no cost, RETAIN is the practical solution for better user experience
      securityGroup.applyRemovalPolicy(RemovalPolicy.RETAIN);

      // Store SG ID for output
      this.retainedSecurityGroupId = securityGroup.securityGroupId;
    }

    // Create all resources atomically
    this.resources = this.createResources(
      createGenericRuntime,
      createAgentBuilderRuntime,
      isAgentCoreNetworkPrivate,
      vpc,
      subnets,
      securityGroup
    );
  }

  private createFileBucket(): Bucket {
    return new Bucket(this, 'AgentCoreFileBucket', {
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      encryption: BucketEncryption.S3_MANAGED,
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });
  }

  private loadConfigurations(
    env: string,
    bucketName: string,
    snsTopicArn?: string
  ) {
    return {
      generic: {
        name: `GenUGenericRuntime${env}`,
        instructions: 'You are a helpful assistant powered by AWS Bedrock.',
        memorySize: 2048,
        dockerPath: 'lambda-python/generic-agent-core-runtime',
        networkMode: 'PUBLIC',
        serverProtocol: 'HTTP',
        environmentVariables: {
          FILE_BUCKET: bucketName,
          MCP_CONFIG_PATH: '/var/task/mcp-configs/generic/mcp.json',
          SUPPORTED_CACHE_FIELDS: JSON.stringify(SUPPORTED_CACHE_FIELDS),
        },
      },
      agentBuilder: {
        name: `GenUAgentBuilderRuntime${env}`,
        instructions:
          'You are a helpful assistant for AgentBuilder powered by AWS Bedrock.',
        memorySize: 2048,
        dockerPath: 'lambda-python/generic-agent-core-runtime',
        networkMode: 'PUBLIC',
        serverProtocol: 'HTTP',
        environmentVariables: {
          FILE_BUCKET: bucketName,
          MCP_CONFIG_PATH: '/var/task/mcp-configs/agent-builder/mcp.json',
          SUPPORTED_CACHE_FIELDS: JSON.stringify(SUPPORTED_CACHE_FIELDS),
          ...(snsTopicArn && {
            DATA_ACCESS_REQUEST_SNS_TOPIC_ARN: snsTopicArn,
          }),
        },
      },
    };
  }

  private createResources(
    createGeneric: boolean,
    createAgentBuilder: boolean,
    isAgentCoreNetworkPrivate: boolean,
    vpc?: IVpc,
    subnets?: ISubnet[],
    securityGroup?: SecurityGroup
  ): RuntimeResources {
    if (!createGeneric && !createAgentBuilder) {
      return { role: this.createExecutionRole() };
    }

    const role = this.createExecutionRole();
    const resources: RuntimeResources = { role };

    if (createGeneric) {
      resources.genericRuntime = this.createRuntime(
        'Generic',
        this.genericRuntimeConfig,
        role,
        isAgentCoreNetworkPrivate,
        vpc,
        subnets,
        securityGroup
      );
    }

    if (createAgentBuilder) {
      resources.agentBuilderRuntime = this.createRuntime(
        'AgentBuilder',
        this.agentBuilderRuntimeConfig,
        role,
        isAgentCoreNetworkPrivate,
        vpc,
        subnets,
        securityGroup
      );
    }

    this.configureRolePermissions(role, this.gatewayArns);
    return resources;
  }

  private createRuntime(
    type: string,
    config: AgentCoreRuntimeConfig,
    role: Role,
    isAgentCoreNetworkPrivate: boolean,
    vpc?: IVpc,
    subnets?: ISubnet[],
    securityGroup?: SecurityGroup
  ): Runtime {
    const networkConfig = this.createNetworkConfiguration(
      isAgentCoreNetworkPrivate,
      vpc,
      subnets,
      securityGroup
    );

    return new Runtime(this, `${type}AgentCoreRuntime`, {
      runtimeName: config.name,
      agentRuntimeArtifact: AgentRuntimeArtifact.fromAsset(
        path.join(__dirname, `../../${config.dockerPath}`)
      ),
      executionRole: role,
      networkConfiguration: networkConfig,
      protocolConfiguration: ProtocolType.HTTP,
      environmentVariables: config.environmentVariables,
    });
  }

  private createNetworkConfiguration(
    isAgentCoreNetworkPrivate: boolean,
    vpc?: IVpc,
    subnets?: ISubnet[],
    securityGroup?: SecurityGroup
  ): RuntimeNetworkConfiguration {
    if (isAgentCoreNetworkPrivate) {
      if (!vpc || !subnets) {
        throw new Error(
          'VPC and Subnets are required for private network configuration'
        );
      }

      return RuntimeNetworkConfiguration.usingVpc(this, {
        vpc,
        vpcSubnets: { subnets },
        securityGroups: securityGroup ? [securityGroup] : undefined,
      });
    } else {
      return RuntimeNetworkConfiguration.usingPublicNetwork();
    }
  }

  private createExecutionRole(): Role {
    const region = Stack.of(this).region;
    const accountId = Stack.of(this).account;

    return new Role(this, 'AgentCoreRuntimeRole', {
      assumedBy: new ServicePrincipal('bedrock-agentcore.amazonaws.com', {
        conditions: {
          StringEquals: { 'aws:SourceAccount': accountId },
          ArnLike: {
            'aws:SourceArn': `arn:aws:bedrock-agentcore:${region}:${accountId}:*`,
          },
        },
      }),
    });
  }

  private configureRolePermissions(role: Role, gatewayArns?: string[]): void {
    // Bedrock permissions
    role.addToPolicy(
      new PolicyStatement({
        sid: 'BedrockModelInvocation',
        effect: Effect.ALLOW,
        actions: [
          'bedrock:InvokeModel',
          'bedrock:InvokeModelWithResponseStream',
        ],
        resources: ['*'],
      })
    );

    // Service-linked role creation
    role.addToPolicy(
      new PolicyStatement({
        sid: 'CreateServiceLinkedRole',
        effect: Effect.ALLOW,
        actions: ['iam:CreateServiceLinkedRole'],
        resources: [
          'arn:aws:iam::*:role/aws-service-role/runtime-identity.bedrock-agentcore.amazonaws.com/AWSServiceRoleForBedrockAgentCoreRuntimeIdentity',
        ],
        conditions: {
          StringEquals: {
            'iam:AWSServiceName':
              'runtime-identity.bedrock-agentcore.amazonaws.com',
          },
        },
      })
    );

    // CodeInterpreter tools
    role.addToPolicy(
      new PolicyStatement({
        sid: 'Tools',
        effect: Effect.ALLOW,
        actions: [
          'bedrock-agentcore:CreateCodeInterpreter',
          'bedrock-agentcore:StartCodeInterpreterSession',
          'bedrock-agentcore:InvokeCodeInterpreter',
          'bedrock-agentcore:StopCodeInterpreterSession',
          'bedrock-agentcore:DeleteCodeInterpreter',
          'bedrock-agentcore:ListCodeInterpreters',
          'bedrock-agentcore:GetCodeInterpreter',
          'bedrock-agentcore:GetCodeInterpreterSession',
          'bedrock-agentcore:ListCodeInterpreterSessions',
        ],
        resources: ['*'],
      })
    );

    // Gateway tools
    role.addToPolicy(
      new PolicyStatement({
        sid: 'AllowGatewayInvocation',
        effect: Effect.ALLOW,
        actions: ['bedrock-agentcore:InvokeGateway'],
        resources: gatewayArns && gatewayArns.length > 0 ? gatewayArns : ['*'],
      })
    );

    this._fileBucket.grantWrite(role);

    // SNS Publish permission for data access request notifications
    if (this._dataAccessRequestTopic) {
      role.addToPolicy(
        new PolicyStatement({
          sid: 'DataAccessRequestSnsPublish',
          effect: Effect.ALLOW,
          actions: ['sns:Publish'],
          resources: [this._dataAccessRequestTopic.topicArn],
        })
      );
    }

    // Data Processing MCP (Athena/Glue) - Phase 1 verification
    // NOTE: Phase 1 grants broad access for verification. Phase 2 will split
    // permissions per department/runtime (see docs/verify-mcp-athena.md).
    const region = Stack.of(this).region;
    const accountId = Stack.of(this).account;

    // Athena + Glue catalog metadata and query execution.
    // Catalog/Glue read APIs require Resource '*' per AWS guidance.
    role.addToPolicy(
      new PolicyStatement({
        sid: 'DataProcessingAthenaGlue',
        effect: Effect.ALLOW,
        actions: [
          'athena:BatchGetQueryExecution',
          'athena:GetQueryExecution',
          'athena:GetQueryResults',
          'athena:GetQueryRuntimeStatistics',
          'athena:ListQueryExecutions',
          'athena:StartQueryExecution',
          'athena:StopQueryExecution',
          'athena:GetDataCatalog',
          'athena:ListDataCatalogs',
          'athena:GetDatabase',
          'athena:GetTableMetadata',
          'athena:ListDatabases',
          'athena:ListTableMetadata',
          'athena:GetWorkGroup',
          'athena:ListWorkGroups',
          'glue:GetDatabase',
          'glue:GetDatabases',
          'glue:GetTable',
          'glue:GetTables',
          'glue:GetPartition',
          'glue:GetPartitions',
          'glue:SearchTables',
          'sts:GetCallerIdentity',
        ],
        resources: ['*'],
      })
    );

    // S3 access scoped to the verification buckets (tax / welfare / athena results)
    const taxBucketArn = `arn:aws:s3:::tax-data-${accountId}-${region}`;
    const welfareBucketArn = `arn:aws:s3:::welfare-data-${accountId}-${region}`;
    const resultsBucketArn = `arn:aws:s3:::athena-query-results-${accountId}-${region}`;

    role.addToPolicy(
      new PolicyStatement({
        sid: 'DataProcessingS3Read',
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

    // Athena query results bucket needs read + write
    role.addToPolicy(
      new PolicyStatement({
        sid: 'DataProcessingS3Results',
        effect: Effect.ALLOW,
        actions: [
          's3:GetObject',
          's3:PutObject',
          's3:ListBucket',
          's3:GetBucketLocation',
        ],
        resources: [resultsBucketArn, `${resultsBucketArn}/*`],
      })
    );
  }

  // Public getters - all non-optional
  public get deployedGenericRuntimeArn(): string | undefined {
    return this.resources.genericRuntime?.agentRuntimeArn;
  }

  public get dataAccessRequestTopicArn(): string | undefined {
    return this._dataAccessRequestTopic?.topicArn;
  }

  public get deployedAgentBuilderRuntimeArn(): string | undefined {
    return this.resources.agentBuilderRuntime?.agentRuntimeArn;
  }

  public getGenericRuntimeConfig(): AgentCoreRuntimeConfig {
    return { ...this.genericRuntimeConfig };
  }

  public getAgentBuilderRuntimeConfig(): AgentCoreRuntimeConfig {
    return { ...this.agentBuilderRuntimeConfig };
  }

  public get fileBucket(): Bucket {
    return this._fileBucket;
  }

  public get fileBucketInfo(): BucketInfo {
    return {
      bucketName: this._fileBucket.bucketName,
      region: Stack.of(this).region,
    };
  }
}
