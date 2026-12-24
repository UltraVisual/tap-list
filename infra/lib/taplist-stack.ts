import * as cdk from 'aws-cdk-lib';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as targets from 'aws-cdk-lib/aws-route53-targets';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import { Construct } from 'constructs';
import * as path from 'path';

export class TaplistStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const appRoot = path.join(__dirname, '..', '..');

    // ---------- Context (populated from cdk.json / env) ----------
    const domainName        = this.node.tryGetContext('domainName')        as string | undefined;
    const hostedZoneId      = this.node.tryGetContext('hostedZoneId')      as string | undefined;
    const certificateArn    = this.node.tryGetContext('certificateArn')    as string | undefined;
    const sesFromAddress    = (this.node.tryGetContext('sesFromAddress')    as string | undefined) || process.env.SES_FROM_ADDRESS || '';
    const appBaseUrl        = (this.node.tryGetContext('appBaseUrl')        as string | undefined) || process.env.APP_BASE_URL || '';

    const hasCustomDomain = Boolean(domainName && hostedZoneId && certificateArn);

    // ---------- DynamoDB tables ----------
    const beersTable = new dynamodb.Table(this, 'BeersTable', {
      tableName: 'TaplistBeers',
      partitionKey: { name: 'id', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    const settingsTable = new dynamodb.Table(this, 'SettingsTable', {
      tableName: 'TaplistSettings',
      partitionKey: { name: 'key', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    const logsTable = new dynamodb.Table(this, 'LogsTable', {
      tableName: 'TaplistLogs',
      partitionKey: { name: 'id', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      timeToLiveAttribute: 'expires_at',
    });

    const tenantsTable = new dynamodb.Table(this, 'TenantsTable', {
      tableName: 'TaplistTenants',
      partitionKey: { name: 'slug', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    // ---------- JWT signing secret ----------
    const jwtSecret = new secretsmanager.Secret(this, 'JwtSecret', {
      description: 'Signing secret for tenant JWT session cookies',
      generateSecretString: {
        excludePunctuation: true,
        includeSpace: false,
        passwordLength: 64,
      },
    });

    // ---------- S3 bucket for uploads ----------
    const uploadsBucket = new s3.Bucket(this, 'UploadsBucket', {
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      cors: [
        {
          allowedMethods: [s3.HttpMethods.GET],
          allowedOrigins: ['*'],
          allowedHeaders: ['*'],
        },
      ],
    });

    // ---------- Lambda function ----------
    const fn = new lambda.Function(this, 'TaplistFunction', {
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'src/lambda.handler',
      code: lambda.Code.fromAsset(appRoot, {
        bundling: {
          image: lambda.Runtime.NODEJS_20_X.bundlingImage,
          local: {
            tryBundle(outputDir: string): boolean {
              const { execSync } = require('child_process');
              execSync(`cp -r ${appRoot}/src ${outputDir}/src`);
              execSync(`cp -r ${appRoot}/views ${outputDir}/views`);
              execSync(`cp -r ${appRoot}/public ${outputDir}/public`);
              execSync(`cp ${appRoot}/package.json ${outputDir}/package.json`);
              execSync(`cp ${appRoot}/package-lock.json ${outputDir}/package-lock.json`);
              // --cpu=x64 --os=linux forces npm to pick the right native
              // binary for sharp (and any other optionalDependencies) when
              // the build host isn't Linux x64 itself (local dev on Mac,
              // ARM CodeBuild, etc). Lambda runs x86_64 Amazon Linux 2.
              execSync('npm ci --omit=dev --cpu=x64 --os=linux', { cwd: outputDir });
              return true;
            },
          },
        },
      }),
      memorySize: 1024,
      timeout: cdk.Duration.seconds(30),
      environment: {
        BEERS_TABLE: beersTable.tableName,
        SETTINGS_TABLE: settingsTable.tableName,
        LOGS_TABLE: logsTable.tableName,
        TENANTS_TABLE: tenantsTable.tableName,
        UPLOADS_BUCKET: uploadsBucket.bucketName,
        JWT_SECRET_ARN: jwtSecret.secretArn,
        SES_FROM_ADDRESS: sesFromAddress,
        APP_BASE_URL: appBaseUrl,
        NODE_ENV: 'production',
      },
    });

    // Grant Lambda permissions
    beersTable.grantReadWriteData(fn);
    settingsTable.grantReadWriteData(fn);
    logsTable.grantReadWriteData(fn);
    tenantsTable.grantReadWriteData(fn);
    uploadsBucket.grantReadWrite(fn);
    jwtSecret.grantRead(fn);

    // Allow Lambda to send email via SES (noop if SES_FROM_ADDRESS is unset).
    fn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['ses:SendEmail', 'ses:SendRawEmail'],
      resources: ['*'],
    }));

    // Lambda Function URL (replaces API Gateway — simpler, no stage prefix, free)
    const fnUrl = fn.addFunctionUrl({
      authType: lambda.FunctionUrlAuthType.NONE,
      invokeMode: lambda.InvokeMode.BUFFERED,
    });

    // ---------- Custom domain, cert, SES identity ----------
    let hostedZone: route53.IHostedZone | undefined;
    let certificate: acm.ICertificate | undefined;
    const domainNames: string[] = [];

    if (hasCustomDomain) {
      hostedZone = route53.HostedZone.fromHostedZoneAttributes(this, 'Zone', {
        hostedZoneId: hostedZoneId!,
        zoneName: domainName!,
      });
      certificate = acm.Certificate.fromCertificateArn(this, 'Cert', certificateArn!);
      domainNames.push(domainName!, `www.${domainName}`);

      // SES domain identity is managed outside CDK — created manually in the
      // SES console, with DKIM CNAMEs already present in the hosted zone.
      // Adding it here would conflict with the existing identity on deploy.
    }

    // ---------- CloudFront distribution ----------
    const s3Origin = origins.S3BucketOrigin.withOriginAccessControl(uploadsBucket);
    const fnUrlDomain = cdk.Fn.select(2, cdk.Fn.split('/', fnUrl.url));
    const lambdaOrigin = new origins.HttpOrigin(fnUrlDomain);

    const distribution = new cloudfront.Distribution(this, 'TaplistCDN', {
      defaultBehavior: {
        origin: lambdaOrigin,
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
        cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
        originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
      },
      additionalBehaviors: {
        '/uploads/*': {
          origin: s3Origin,
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        },
        '/public/*': {
          origin: lambdaOrigin,
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          cachePolicy: new cloudfront.CachePolicy(this, 'StaticCachePolicy', {
            defaultTtl: cdk.Duration.days(7),
            maxTtl: cdk.Duration.days(30),
            minTtl: cdk.Duration.hours(1),
            enableAcceptEncodingGzip: true,
            enableAcceptEncodingBrotli: true,
            queryStringBehavior: cloudfront.CacheQueryStringBehavior.all(),
          }),
        },
      },
      ...(hasCustomDomain ? { domainNames, certificate } : {}),
    });

    // ---------- Route 53 alias records ----------
    if (hasCustomDomain && hostedZone) {
      const target = route53.RecordTarget.fromAlias(new targets.CloudFrontTarget(distribution));

      new route53.ARecord(this, 'ApexARecord', {
        zone: hostedZone,
        recordName: domainName!,
        target,
      });
      new route53.AaaaRecord(this, 'ApexAaaaRecord', {
        zone: hostedZone,
        recordName: domainName!,
        target,
      });
      new route53.ARecord(this, 'WwwARecord', {
        zone: hostedZone,
        recordName: `www.${domainName}`,
        target,
      });
      new route53.AaaaRecord(this, 'WwwAaaaRecord', {
        zone: hostedZone,
        recordName: `www.${domainName}`,
        target,
      });
    }

    // ---------- Outputs ----------
    new cdk.CfnOutput(this, 'FunctionUrl', {
      value: fnUrl.url,
      description: 'Lambda Function URL (direct access)',
    });

    new cdk.CfnOutput(this, 'CloudFrontUrl', {
      value: `https://${distribution.distributionDomainName}`,
      description: 'CloudFront URL',
    });

    if (hasCustomDomain) {
      new cdk.CfnOutput(this, 'CustomDomainUrl', {
        value: `https://${domainName}`,
        description: 'Primary custom domain',
      });
    }

    new cdk.CfnOutput(this, 'UploadsBucketName', {
      value: uploadsBucket.bucketName,
      description: 'S3 bucket for image uploads',
    });

    new cdk.CfnOutput(this, 'BeersTableName', {
      value: beersTable.tableName,
      description: 'DynamoDB table for beers',
    });

    new cdk.CfnOutput(this, 'SettingsTableName', {
      value: settingsTable.tableName,
      description: 'DynamoDB table for settings',
    });

    new cdk.CfnOutput(this, 'TenantsTableName', {
      value: tenantsTable.tableName,
      description: 'DynamoDB table for tenants',
    });
  }
}
