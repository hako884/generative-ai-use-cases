# 第 2 段階 実装ドキュメント：カタログ全員参照 ＋ データアクセス申請制

ブランチ: `verify/mcp-chat`
前提: 第 1 段階（`docs/verify-mcp-athena.md`）が完了し、Agent Builder × Data Processing MCP で
Athena 分析が動作することを確認済み。

## ゴール

アクセスガバナンスモデルを実装する。

- **データカタログ（メタデータ）は全員参照可**: どの DB / テーブルが存在し、どんなスキーマかは
  全ログインユーザーが参照できる。
- **実データへのアクセスは申請制**: 実レコードの参照（Athena クエリ実行＋結果取得）は、
  デフォルト不可。ユーザーが申請すると **管理者にメール通知**が飛び、承認（Cognito グループ追加）
  されて初めて対象データにアクセスできる。

## 確定した決定事項

| 項目                 | 決定                                                                      |
| -------------------- | ------------------------------------------------------------------------- |
| 通知方式             | **Amazon SNS**（トピックに管理者メールをサブスクライブ）                  |
| 管理者メールアドレス | **hayakoh@amazon.co.jp**                                                  |
| 申請履歴の記録       | **なし**（第 2 段階では通知のみ。DynamoDB 記録は将来拡張）                |
| リージョン           | ap-northeast-1（第 1 段階と統一）                                         |
| 認可方式             | **AgentCore Runtime JWT Authorizer**（Cognito IDトークン + CustomClaims） |

## 権限境界（第 1 段階で確認済みの事実）

Data Processing MCP のツールは必要権限で分離できる。

| 区分             | 主なツール / 操作                                                                                                                               | 必要権限                                                                                                                                         | 誰が使える             |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------- |
| **カタログ参照** | `manage_aws_athena_databases_and_tables`（list-databases, get-table-metadata 等）、`manage_aws_athena_data_catalogs`（list/get）、Glue get/list | `glue:Get*`/`List*`、`athena` メタデータ参照系、`sts:GetCallerIdentity`。**`--allow-write` 不要・S3 データアクセス不要**                         | 全員                   |
| **データ参照**   | `manage_aws_athena_query_executions`（start-query-execution, get-query-results）                                                                | `athena:StartQueryExecution` 等 ＋ 対象データ S3 `s3:GetObject` ＋ 結果バケット S3 ＋ MCP フラグ `--allow-write`/`--allow-sensitive-data-access` | 承認されたユーザーのみ |

## アーキテクチャ

```
[認可モデル]
  AgentCore Runtime の JWT Authorizer が認可の制御点。
  authenticatedRole は共通（グループ専用 IAM ロール不要）。
  Cognito グループ情報は IDトークンの cognito:groups クレームで伝搬。
  ユーザーは GenU の AgentCore ユースケースから部署 Runtime を利用。

[標準（全員）]
  Cognito ユーザー（無所属でも可）
    → authenticatedRole（変更なし）
    → AgentCore ユースケースから AgentBuilder Runtime を利用（IAM 認証、既存のまま）
      カタログ参照・申請通知はここで行う

[申請・承認後（データアクセス可）]
  管理者が対象ユーザーを Cognito グループ（例: tax-analysts / welfare-analysts）へ追加
    → ユーザー再ログイン（IDトークン更新 → cognito:groups にグループ反映）
    → AgentCore ユースケースに部署データ Runtime が表示される（cognito:groups による UI 出し分け）
    → フロントから部署データ Runtime を JWT Bearer で呼び出し
    → 部署データ Runtime（JWT Authorizer: cognito:groups CONTAINS "tax-analysts" 等）
         実行ロール: カタログ参照権限 + 対象バケット + 対象 Glue DB + 結果バケット + Athena クエリ実行
         MCP: Data Processing MCP（--allow-write, --allow-sensitive-data-access）
```

ポイント:

- **認可は AgentCore Runtime の JWT Authorizer が担う**（IAM ロール分離不要）。
- authenticatedRole は全員共通。グループ専用ロールの複製問題を回避。
- ユーザーは GenU の **AgentCore ユースケース**から Runtime を利用。
- 部署 Runtime は JWT Bearer トークンで呼び出す（AWS SDK 不使用、fetch + Authorization: Bearer <accessToken>）。
  ※ Access Token を使う（ID Token ではない）。Cognito Authorizer は `client_id` クレームを検証するが、これは Access Token にのみ含まれるため。
- カタログ参照・申請通知は既存 AgentBuilder Runtime（IAM 認証）で行う。
- Runtime 内コードで Authorization ヘッダーからトークンをデコードし、申請者情報等を取得可能
  （Request Header Allowlist 設定 + `jwt.decode`、署名検証は Runtime が実施済み）。
- 「誰がどの実データにアクセスできるか」は Cognito グループ＝管理者の承認操作で制御。
- 第 1 段階で作成した部署別バケット/DB（tax / welfare）をそのまま活用。
- GenU の DynamoDB チャット履歴と同じセキュリティモデル
  （アプリケーション層で認可判定、IAM はインフラ権限のみ）。

## 認可方式の設計根拠

### 検討した代替案と却下理由

| 方式                                                                  | 問題点                                                                                                                                                                                   |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Identity Pool RoleMapping（Token/Rules方式）でグループ専用 IAM ロール | グループロールに authenticatedRole と同じ権限（Polly, Transcribe, Lambda Invoke, MCP 等）を複製する必要あり。既存 construct が 6 箇所で authenticatedRole に権限付与しており保守コスト大 |
| Lambda を仲介層として挟む                                             | AgentCore のストリーミングを中継する実装が必要。既存フロントの変更大                                                                                                                     |
| AgentCore Gateway を仲介                                              | 同様に機能するが、Runtime 自体に JWT Authorizer を設定可能なため不要な追加レイヤー                                                                                                       |
| authenticatedRole に全 Runtime Invoke 権限 + UI 出し分けのみ          | UI を迂回して直接 InvokeAgentRuntime 可能。仲介層なし＝強制力なし                                                                                                                        |

### 採用方式: AgentCore Runtime JWT Authorizer

- Runtime 自体が認可の制御点になる（API Gateway + Cognito Authorizer と同等のモデル）。
- Cognito IDトークンの `cognito:groups` クレームを `CustomClaims` で検証。
- トークンの署名検証は AgentCore Runtime が実施 → Runtime コード内で再検証不要。
- AWS SDK（boto3/@aws-sdk）は JWT 認証での Invoke をサポートしないため、
  フロントは `fetch` + `Authorization: Bearer <accessToken>` で直接 HTTP リクエスト。
  ※ ID Token ではなく Access Token を使うこと（`client_id` クレーム検証のため）。
- GenU の既存パターン（API Gateway へのリクエスト: `useHttp.ts`）と同じ呼び出し方式。

参照ドキュメント:

- [Configure inbound JWT authorizer](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/inbound-jwt-authorizer.html)
- [Authenticate and authorize with Inbound Auth and Outbound Auth](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-oauth.html)
- [CloudFormation: CustomJWTAuthorizerConfiguration](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-properties-bedrockagentcore-runtime-customjwtauthorizerconfiguration.html)

## 申請＝通知フロー

1. ユーザーがサインアップ（無所属）。ログイン後、AgentCore ユースケースの AgentBuilder Runtime で
   **カタログは自由に参照可能**。
2. 実データを見たい → AgentBuilder Runtime の Agent に依頼 → `request_data_access` ツールが発火 →
   **SNS 経由で管理者（hayakoh@amazon.co.jp）にメール通知**（申請者・対象 DB/テーブル・理由を含む）。
3. 管理者がメールを確認し、妥当なら対象ユーザーを Cognito の部署グループに追加（承認）。
   - 操作: AWS コンソール or CLI `aws cognito-idp admin-add-user-to-group`
4. ユーザーが再ログイン（トークン更新 → `cognito:groups` にグループ反映）→
   AgentCore ユースケースに部署データ Runtime が表示され、実データにクエリ可能。
5. 権限剥奪はグループから外す（再ログインで反映）。

---

## 進め方（2 段階に分割）

第 2 段階自体が大きいため、さらに 2-a / 2-b / 2-c / 2-d に分割して進める。
各サブ段階で「コード変更 → レビュー → デプロイ → 動作確認」を 1 サイクル回す。

**順序方針**: 先に**認可（権限分離）**を確立し、次に**ワークグループ分離**、次に**フロント出し分け＋可視化**、その上で**申請通知**を載せる。
「分離された状態」を作ってから「申請→承認で穴を開ける」フローを確認する流れ。

### サブ段階 2-a：部署別データ Runtime ＋ JWT Authorizer 認可（権限分離を先に確立）

目的: 承認されたユーザーだけが実データにアクセスできる分離を実装・確認する。
認可は AgentCore Runtime の JWT Authorizer で実現（IAM ロール分離不要）。
ユーザーは GenU の AgentCore ユースケース（`agentCoreExternalRuntimes` で登録）から利用する。

構成方針:

- 部署 Runtime は **別 CDK スタック（`DepartmentRuntimeStack`）として作成**する。
  GenU の `generic-agent-core.ts` は GenU 管理の Runtime（Generic / AgentBuilder）専用であり、
  カスタム Runtime は外部作成 → ARN 登録が GenU の標準的な利用方法
  （[DEPLOY_OPTION.md: Enabling AgentCore Use Case](docs/en/DEPLOY_OPTION.md) 参照）。
- `DepartmentRuntimeStack` は `create-stacks.ts` に登録し、GenU と一緒にデプロイする
  （差分デプロイのため既存スタックへの影響なし）。
- UserPool / UserPoolClient は `GenerativeAiUseCasesStack` から参照を受け取る
  （`departmentRuntimeStack.addDependency(generativeAiUseCasesStack)` で依存関係管理）。
- 作成後の ARN は CfnOutput で出力。`agentCoreExternalRuntimes` への登録はデプロイ後に実施。

実装済み:

- `packages/cdk/lib/department-runtime-stack.ts` — 部署 Runtime スタック本体
- `packages/cdk/lib/create-stacks.ts` — スタック登録（import + インスタンス化 + 依存関係）
- `packages/cdk/lambda-python/generic-agent-core-runtime/mcp-configs/tax/mcp.json` — Tax MCP 設定
- `packages/cdk/lambda-python/generic-agent-core-runtime/mcp-configs/welfare/mcp.json` — Welfare MCP 設定

1. **部署別 mcp.json** … `mcp-configs/tax/mcp.json`, `mcp-configs/welfare/mcp.json`（新規）。
   Data Processing MCP を `--allow-write`, `--allow-sensitive-data-access` 付きで定義。
2. **部署 Runtime 用 CDK スタック（GenU 外、新規）** …
   - 同じリポジトリ内に別スタック（例: `packages/cdk/lib/department-runtime-stack.ts`）を作成。
   - TaxDataRuntime:
     - 実行ロール: カタログ参照 + tax バケット + tax_db + 結果バケット + Athena クエリ実行。
     - JWT Authorizer: `RuntimeAuthorizerConfiguration.usingCognito()` で
       `CustomClaims` に `cognito:groups` CONTAINS `tax-analysts` を要求。
     - Request Header Allowlist: `Authorization` ヘッダーを Runtime コードに転送。
     - MCP: `mcp-configs/tax/mcp.json`
   - WelfareDataRuntime:
     - 実行ロール: カタログ参照 + welfare バケット + welfare_db + 結果バケット + クエリ実行。
     - JWT Authorizer: `CustomClaims` に `cognito:groups` CONTAINS `welfare-analysts` を要求。
     - Request Header Allowlist: `Authorization` ヘッダーを Runtime コードに転送。
     - MCP: `mcp-configs/welfare/mcp.json`
3. **Cognito グループ作成（CDK）** … `tax-analysts`, `welfare-analysts`。
   - GenU の auth.ts に追加するか、部署 Runtime スタック側で作成するか要判断。
   - Identity Pool RoleMapping は不要（authenticatedRole 共通のまま）。
4. **`agentCoreExternalRuntimes` に部署 Runtime を登録（cdk.json or parameter.ts）** …
   デプロイ後に得られた ARN を登録し、GenU を再デプロイして AgentCore ユースケースに表示。
   ```json
   {
     "agentCoreExternalRuntimes": [
       {
         "name": "TaxDataRuntime",
         "display_name": "税データ分析エージェント",
         "description": "税データへのAthenaクエリを実行できます（tax-analystsグループ所属者のみ）",
         "arn": "<TaxDataRuntime ARN>"
       },
       {
         "name": "WelfareDataRuntime",
         "display_name": "生活保護データ分析エージェント",
         "description": "生活保護データへのAthenaクエリを実行できます（welfare-analystsグループ所属者のみ）",
         "arn": "<WelfareDataRuntime ARN>"
       }
     ]
   }
   ```
5. **フロント変更（useAgentCoreApi.ts）** …
   - JWT 認証 Runtime の場合: AWS SDK (`InvokeAgentRuntimeCommand`) ではなく
     `fetch` + `Authorization: Bearer <accessToken>` で直接 HTTP リクエスト。
     Access Token は `fetchAuthSession().tokens?.accessToken?.toString()` で取得。
     ※ ID Token を使うと `Claim 'client_id' value mismatch` エラーになる。
   - IAM 認証 Runtime（既存）はそのまま SDK 利用。
   - Runtime の認証方式を `agentCoreExternalRuntimes` の設定に `authType: 'jwt'` で指定し呼び分け。
   - 実装済み: `useAgentCore.ts` で ARN から `authType` を自動判定し `useAgentCoreApi.ts` に渡す。
6. **第 1 段階の AgentBuilder Runtime ロール整理** … 第 1 段階で付けた広域 Athena/S3 権限を、
   部署 Runtime に役割分担し直す（AgentBuilder Runtime はカタログ参照のみに縮小）。

動作確認（2-a）:

- 無所属ユーザーが CatalogRuntime で DB/テーブル一覧・スキーマを参照できる（申請不要）。
- 無所属ユーザーが TaxDataRuntime を呼ぶと JWT Authorizer が 401/403 で拒否。
- `tax-analysts` ユーザーが TaxDataRuntime で `tax_db` にクエリでき、`welfare_db` には不可。
- 承認（手動グループ追加）→ 再ログイン → データアクセス可能、の運用フローが動く。

### サブ段階 2-b：ワークグループ分離（クエリ結果の部署間漏洩防止）

目的: Athena クエリ結果の出力先を部署ごとに分離し、結果バケット経由の情報漏洩を防ぐ。

背景:

- 第 1 段階では結果バケットは 1 つ共用（`athena-query-results-{accountId}-ap-northeast-1`）。
- 部署 Runtime の実行ロールに結果バケット全体の S3 権限を付けると、
  他部署のクエリ結果ファイルも読めてしまう可能性がある。
- 2-a 時点では共用のまま進め（MCP ツールが自分のクエリ結果しか取得しないため実質安全）、
  本ステップで正式に分離する。

実装内容:

1. **Athena ワークグループ作成（CDK）** … `tax-workgroup`, `welfare-workgroup`。
   - `resultConfiguration.outputLocation`: `s3://{結果バケット}/tax/`, `s3://{結果バケット}/welfare/`
   - `enforceWorkGroupConfiguration: true`（ユーザーが出力先を上書き不可）
2. **実行ロールの Athena 権限をワークグループで絞る（CDK）** …
   - TaxDataRuntime: `athena:StartQueryExecution` 等の Resource を
     `arn:aws:athena:{region}:{account}:workgroup/tax-workgroup` のみに限定
   - WelfareDataRuntime: 同様に `workgroup/welfare-workgroup` のみ
3. **実行ロールの S3 権限をプレフィックスで絞る（CDK）** …
   - TaxDataRuntime: `s3://{結果バケット}/tax/*` のみ PutObject/GetObject 許可
   - WelfareDataRuntime: `s3://{結果バケット}/welfare/*` のみ許可
4. **MCP にワークグループを指定** … 環境変数 or mcp.json でワークグループ名を渡し、
   クエリ実行時に使用するワークグループを固定する。

セキュリティ担保（3重）:

- **IAM（ワークグループ）**: 実行ロールが指定ワークグループでしかクエリ実行できない
- **IAM（S3プレフィックス）**: 実行ロールが自部署の結果プレフィックスしか読み書きできない
- **Athena（enforceWorkGroupConfiguration）**: クエリ実行時に出力先を上書きできない

動作確認（2-b）:

- TaxDataRuntime のクエリ結果が `/tax/` プレフィックス配下に出力される。
- TaxDataRuntime の実行ロールで `/welfare/` 配下のオブジェクトにアクセスできない。
- ワークグループ指定によりクエリ結果出力先が強制される（上書き不可）。

**2-b 実施結果（2026-06-12 完了）:**

✅ 全項目確認済み。CloudTrail 生データで以下を確証：

- welfare-workgroup 未指定時 → IAM `AccessDenied`（22:17, 22:20 UTC）
- 正しいワークグループ指定後 → SUCCESS（tax: 22:35, 22:36 / welfare: 22:32, 22:33 UTC）
- Tax ロールが welfare バケットに出力しようとして `InvalidRequestException`（S3 権限不足）

実装した内容：

1. `CfnWorkGroup`（tax-workgroup, welfare-workgroup）作成、`enforceWorkGroupConfiguration: true`
2. IAM ポリシーの Athena クエリ実行権限を各ワークグループ ARN のみに限定
3. S3 結果バケットの権限を `/tax/*`, `/welfare/*` プレフィックスに限定
4. `ATHENA_WORKGROUP` 環境変数を Runtime に設定
5. `config.py` の `get_system_prompt()` で環境変数の値をリテラルとしてシステムプロンプトに注入
   （Data Processing MCP にはワークグループを静的に固定する設定がないため、プロンプトで制御）

既知事項：

- 同一ブラウザで別ユーザーに切り替えた場合、Zustand ストアがクリアされず前ユーザーのメッセージが表示に残る。
  DynamoDB レベルではユーザー間のデータは完全に分離されており、データ漏洩ではない（in-memory 表示の問題）。
  ハードリロードで解消。GenU 本体の signOut 時に Zustand リセットを追加すれば根本対応可能。

### サブ段階 2-c：フロント出し分け＋アクセス可能データの可視化

目的: ユーザーが自分に関係のある Runtime だけを見え、アクセス可能なデータをすぐに把握できるようにする。

#### 着手前の現状整理

- 現在: 全ユーザーに全 Runtime（TaxDataRuntime, WelfareDataRuntime）が表示される
- `agentCoreExternalRuntimes` の各エントリに `requiredGroup` フィールドが設定済み:
  - TaxDataRuntime: `requiredGroup: "tax-analysts"`
  - WelfareDataRuntime: `requiredGroup: "welfare-analysts"`
- フロント型 `AgentCoreConfiguration` に `requiredGroup?: string` は定義済み
- CDK Zod スキーマにも `requiredGroup` は追加済み
- セキュリティ的には JWT Authorizer が拒否するので、出し分けは UX 改善

#### 実装タスク

**タスク 1: ユーザーの cognito:groups を取得する仕組み**

場所: `packages/web/src/hooks/` に既存の認証フックがあるか確認。なければ作成。

```
fetchAuthSession() → tokens.idToken → デコード → payload['cognito:groups']
```

ID Token の payload に `cognito:groups: ["tax-analysts"]` が入っている。
`jwt-decode` ライブラリ（or 手動 base64 デコード）で取得可能。

確認すべきファイル:

- `packages/web/src/hooks/useAuth.ts` or 類似（既存があるか確認）
- `packages/web/src/pages/AgentCorePage.tsx`（Runtime リストの表示部分）
- `packages/web/src/hooks/useAgentCore.ts`（`getAllAvailableRuntimes()`, `getExternalRuntimes()`）

**タスク 2: Runtime 表示フィルタリング**

場所: `packages/web/src/hooks/useAgentCore.ts`

`getExternalRuntimes()` or `getAllAvailableRuntimes()` で返す配列を、
ユーザーの `cognito:groups` に基づいてフィルタリングする。

ロジック:

```typescript
// requiredGroup が未設定 → 全員に表示
// requiredGroup が設定 → ユーザーの groups に含まれる場合のみ表示
runtimes.filter(
  (r) => !r.requiredGroup || userGroups.includes(r.requiredGroup)
);
```

**タスク 3: アクセス可能データのガイダンス表示**

2 つのアプローチ候補:

- A) Runtime 選択時に description を強調表示（既存の `description` フィールドを活用）
- B) Runtime の system prompt に「あなたは {db} にアクセスできます」を動的に追加
  → これは 2-b で `config.py` に `ATHENA_WORKGROUP` を注入したのと同じパターンで可能

最小実装は A（UI 側で description を見せるだけ）。

**タスク 4: AgentBuilder Runtime ロール縮小（任意・別途可）**

`packages/cdk/lib/construct/generic-agent-core.ts` の `configureRolePermissions()` から
広域 Athena/S3 権限を削除し、カタログ参照のみに縮小。
影響範囲が広いので慎重に。AgentBuilder で他の MCP も使っている場合は権限が必要。

#### 実装の進め方

1. まず `AgentCorePage.tsx` で Runtime リストがどう表示されるか読む
2. ID Token から `cognito:groups` を取得するユーティリティを作成（or 既存確認）
3. `useAgentCore.ts` の `getExternalRuntimes()` にフィルタを追加
4. ローカルビルド確認 → デプロイ → テストユーザー 3 種で確認

#### テスト方法

| ユーザー                                    | 期待表示                               |
| ------------------------------------------- | -------------------------------------- |
| tax-user@example.com (tax-analysts)         | TaxDataRuntime のみ                    |
| welfare-user@example.com (welfare-analysts) | WelfareDataRuntime のみ                |
| nogroup-user@example.com (無所属)           | 部署 Runtime なし（AgentBuilder のみ） |

パスワードは全て `TestPass123!`

動作確認（2-c）:

- 無所属ユーザーのAgentCoreユースケースに部署 Runtime が表示されない。
- tax-analysts ユーザーには TaxDataRuntime のみ表示される。
- Runtime 選択時にアクセス可能なデータが明示される。

### サブ段階 2-d：申請通知（SNS）

目的: 「実データ申請でメールが飛ぶ」申請フローを 2-a / 2-b の分離の上に載せる。

実装内容:

1. **SNS トピック作成（CDK）** … 申請通知用。`hayakoh@amazon.co.jp` をメールサブスクリプション。
   - 管理者メールを `cdk.json` のパラメータ化（例: `dataAccessRequestNotificationEmail`）。
2. **`request_data_access` カスタムツール** … `src/tools.py` に Strands `@tool` 追加。
   引数: 対象 DB/テーブル・理由。`sns:Publish` で申請内容を送信。
   申請者情報は Authorization ヘッダーの JWT をデコードして取得
   （`sub`, `email`, `cognito:username` 等。署名検証は Runtime 実施済みのためスキップ可）。
   - AgentBuilder Runtime に追加（環境変数でトピック ARN を渡す）。
3. **AgentBuilder Runtime 実行ロールに `sns:Publish` 追加（CDK）** … 申請通知トピック宛。
4. **AgentBuilder Runtime に SNS トピック ARN を環境変数で渡す（CDK）**。

動作確認（2-d）:

- AgentBuilder Runtime のエージェントに「税データにアクセスしたい」と依頼 →
  `request_data_access` 発火 → **hayakoh@amazon.co.jp にメールが届く**（申請者・対象・理由を含む）。
- 管理者がメールを見て対象ユーザーを `tax-analysts` に追加 → ユーザー再ログイン →
  2-a で作った TaxDataRuntime で実データにアクセスできる（申請→承認→アクセスの一連が通る）。

---

## 変更が想定されるファイル

| ファイル                                               | サブ段階 | 変更概要                                                          |
| ------------------------------------------------------ | -------- | ----------------------------------------------------------------- |
| `.../mcp-configs/tax/mcp.json`, `.../welfare/mcp.json` | 2-a      | 部署データ用 MCP（write あり）                                    |
| `packages/cdk/lib/department-runtime-stack.ts`（新規） | 2-a      | 部署 Runtime + 実行ロール + JWT Authorizer（GenU 外の別スタック） |
| `packages/cdk/lib/construct/auth.ts` or 部署スタック   | 2-a      | Cognito グループ作成（RoleMapping 不要）                          |
| `packages/cdk/cdk.json` or `packages/cdk/parameter.ts` | 2-a      | `agentCoreExternalRuntimes` に部署 Runtime ARN 登録               |
| `packages/web/src/hooks/useAgentCoreApi.ts`            | 2-a      | JWT 認証 Runtime 用に fetch + Bearer 追加（IAM 既存と呼び分け）   |
| Athena ワークグループ（部署 Runtime スタック内）       | 2-b      | 部署別ワークグループ + 結果出力先分離                             |
| `packages/web/src/hooks/useAgentCore.ts` ほか          | 2-c      | Runtime 出し分け（cognito:groups 参照）                           |
| SNS トピック（CDK、新規 or 既存 construct 内）         | 2-d      | 申請通知トピック + メールサブスクリプション                       |
| `packages/cdk/cdk.json`                                | 2-d      | 管理者メールアドレス等のパラメータ追加                            |
| `.../generic-agent-core-runtime/src/tools.py`          | 2-d      | `request_data_access` ツール（SNS Publish）                       |
| `.../generic-agent-core-runtime/app.py`                | 2-a      | Authorization ヘッダーからクレーム取得                            |
| `.../generic-agent-core-runtime/requirements.txt`      | 2-a      | `PyJWT` 追加                                                      |

## テストユーザー

| ユーザー                 | パスワード   | グループ         | 期待される動作                            |
| ------------------------ | ------------ | ---------------- | ----------------------------------------- |
| tax-user@example.com     | TestPass123! | tax-analysts     | TaxDataRuntime ✅ / WelfareDataRuntime ❌ |
| welfare-user@example.com | TestPass123! | welfare-analysts | TaxDataRuntime ❌ / WelfareDataRuntime ✅ |
| nogroup-user@example.com | TestPass123! | なし             | 両方 ❌ (401 Authorization denied)        |

- User Pool: `ap-northeast-1_eHGwRA40u`
- Client ID: `35c6bh7ln3bepjlebhel3h9foq`
- ログイン URL: `https://d29h0twk1vqifn.cloudfront.net`

## 技術的注意

- **JWT Authorizer 設定**: `CreateAgentRuntime` の `authorizerConfiguration.customJWTAuthorizer` で設定。
  CDK では `RuntimeAuthorizerConfiguration.usingCognito()` を使用。
  - `DiscoveryUrl`: `https://cognito-idp.{region}.amazonaws.com/{userPoolId}/.well-known/openid-configuration`
  - `AllowedClients`: Cognito User Pool Client ID
  - `CustomClaims`: 部署 Runtime では `cognito:groups` CONTAINS `{group-name}` を設定
- **IAM 認証と JWT 認証の排他**: AgentCore Runtime は IAM SigV4 と JWT Bearer のいずれか一方のみ。
  JWT Authorizer を設定した Runtime は SDK の `InvokeAgentRuntimeCommand` では呼べない。
  フロントは `fetch` で直接 HTTP リクエストを送信する。
- **Access Token を使うこと（重要）**: Cognito の JWT Authorizer は `client_id` クレームを検証する。
  `client_id` クレームは **Access Token** にのみ含まれる（ID Token では `aud` という名前になり不一致になる）。
  フロントは `Authorization: Bearer <accessToken>` を送信すること。
  - ID Token で送ると `Claim 'client_id' value mismatch with configuration` エラーになる。
  - `fetchAuthSession().tokens?.accessToken?.toString()` で取得する。
- **Request Header Allowlist**: Runtime 作成時に `requestHeaderConfiguration` を設定し、
  `Authorization` ヘッダーを Runtime コードに転送可能にする。
- **Runtime 内での JWT デコード**: `PyJWT` ライブラリで `jwt.decode(token, options={"verify_signature": False})`。
  署名検証は AgentCore Runtime が実施済みのためスキップ可。
- **SNS サブスクリプション**: デプロイ後、hayakoh@amazon.co.jp に届く購読確認メールの
  リンクをクリックしないと通知が届かない（Confirmed になるまで Pending）。
- **横断分析（税 × 生活保護 JOIN）**: 部署 Runtime を分離すると、片方の Runtime では
  両バケットにアクセスできない。横断が必要なら「横断グループ / 横断 Runtime（両方に読み取り可）」
  を別途用意する（本ドキュメントの初期スコープ外。要否は 2-b 着手時に判断）。
- **既存の AgentCore 呼び出し（AgentBuilder 等）との共存**:
  JWT Authorizer は Runtime 単位で設定するため、既存の Runtime（AgentBuilder 等）は
  IAM 認証のまま維持可能。新規作成する部署 Runtime のみ JWT 認証にする。

## AgentCore Gateway と mcp-proxy-for-aws（参考）

AgentCore Runtime から AWS 外部のサービス（Tavily, Slack 等）にアクセスする場合の構成：

```
AgentCore Runtime 内のエージェント
    ↓ (MCP プロトコル/STDIO)
mcp-proxy-for-aws（Runtime内で動くプロセス、SigV4 署名を自動付与）
    ↓ (HTTPS + SigV4)
AgentCore Gateway（MCP エンドポイント、インバウンド認証 + アウトバウンド認証を一元管理）
    ↓ (OAuth/API Key 等)
外部サービス
```

- **AgentCore Gateway**: 外部 API を MCP 互換ツールとして公開するインバウンドゲートウェイ。
  API Gateway と同様の位置づけで、Runtime から見ると「MCP で呼べるツール」として見える。
- **mcp-proxy-for-aws** ([GitHub](https://github.com/aws/mcp-proxy-for-aws)):
  Runtime 内でローカルに動く SigV4 署名プロキシ。MCP クライアントから見ると普通の MCP サーバーに見え、
  裏側で Gateway への IAM 認証処理を透過的に行う。
- **agentCoreGatewayArns**: CDK で指定すると `bedrock-agentcore:InvokeGateway` の IAM ポリシーが
  指定 ARN のみに絞られる（最小権限の原則）。未指定時は `"*"` になる。

MCP 設定例（`mcp.json`）:

```json
{
  "tavily-gateway": {
    "command": "uvx",
    "args": [
      "mcp-proxy-for-aws",
      "https://<gateway-id>.gateway.bedrock-agentcore.<region>.amazonaws.com/mcp"
    ]
  }
}
```

本構成は部署 Runtime とは直接関係しないが、将来的に外部データソース連携が必要になった際に活用可能。

## 残論点（実装中に確認）

- グループ粒度（部署単位で十分か）。
- 承認操作を GenU 画面内で行いたいか（管理 UI の要否。現状は Cognito 側で手動）。
- 第 1 段階の AgentBuilder Runtime を最終的にどう位置づけるか
  （CatalogRuntime に統合 / 併存）。
- カタログ参照の範囲（全 DB を全員に見せてよいか）。
- フロントで JWT 認証 Runtime と IAM 認証 Runtime を呼び分ける実装
  （Runtime の認証方式を設定で持つか、ARN 等から判別するか）。

## 開発 Tips

### ローカル確認を優先する

CDK Deploy は 3〜6 分かかる。以下の確認はデプロイ前にローカルで行う：

- **CDK synth でテンプレート確認**: `npx -w packages/cdk cdk synth <StackName>` で CloudFormation テンプレートを出力し、IAM ポリシーやリソース定義を目視確認
- **TypeScript コンパイル確認**: `npx -w packages/cdk tsc --noEmit` で型エラーを事前検出
- **フロントのビルド確認**: `npm -w packages/web run build` でビルドエラーを事前検出

### CDK 関連

- **差分確認**: `npx -w packages/cdk cdk diff <StackName>` でデプロイ前に変更差分を確認
- **単一スタックのみデプロイ**: 全スタック (`npm run cdk:deploy`) ではなく `npx -w packages/cdk cdk deploy <StackName> --require-approval never` で対象スタックのみデプロイすると速い
- **AgentCoreStack は ARM ビルド**: x86_64 環境では事前に `docker run --privileged --rm tonistiigi/binfmt --install arm64` が必要（再起動でリセット）

### AgentCore Runtime 関連

- **JWT Authorizer は Access Token を使う**: ID Token ではなく Access Token を送ること。Cognito Authorizer は `client_id` クレームを検証するが、これは Access Token にのみ含まれる
- **セッション ID は 33 文字以上**: `X-Amzn-Bedrock-AgentCore-Runtime-Session-Id` ヘッダーの値は 33 文字以上必要（UUID 1 つでは不足、2 つ繋げるか長い文字列を使う）
- **JWT 認証と IAM 認証は排他**: 1 つの Runtime にはどちらか一方のみ設定可能。JWT Authorizer を設定した Runtime は AWS SDK (`InvokeAgentRuntimeCommand`) では呼べない
- **Runtime の更新反映**: MCP 設定やコードを変更した場合、Runtime の再デプロイ（CDK Deploy）が必要。Docker イメージが再ビルドされる

### Athena / Data Processing MCP 関連

- **ワークグループの OutputLocation**: 未設定だとクエリ結果の書き込み先がなくエラーになる。ワークグループ作成時に必ず設定する
- **`--allow-write` と `--allow-sensitive-data-access`**: Data Processing MCP でクエリ実行するには両フラグが必要
- **Glue/Athena メタデータ参照は Resource `*`**: AWS の仕様で `glue:GetDatabase` 等のメタデータ参照 API は Resource を絞れない

### フロント関連

- **CloudFront キャッシュ**: デプロイ後は Ctrl+Shift+R（ハードリロード）で確認。古い JS がキャッシュされていると変更が反映されない
- **環境変数の反映**: `VITE_APP_*` 環境変数はビルド時に埋め込まれるため、CDK Deploy（フロント再ビルド）しないと反映されない
- **Zod スキーマとフロント型の両方を更新**: `cdk.json` に新しいフィールドを追加する際は `stack-input.ts` の Zod スキーマと `packages/types/src/` の型定義の両方を更新しないとフロントに伝わらない

### テスト・動作確認

- **curl で直接 Runtime を叩く**: フロント経由せず `pycognito` でトークン取得 → curl で直接 API を叩くと問題の切り分けが速い
- **テストユーザー**: `aws cognito-idp admin-create-user` + `admin-set-user-password --permanent` + `admin-add-user-to-group` のセットで即利用可能なユーザーを作成
- **トークン更新**: グループ追加後は再ログイン（再認証）しないとトークンにグループ情報が反映されない

## 注意事項

- データはすべて架空。生活保護データは機微情報を扱う想定の検証だが内容はダミー。
- 本ブランチの変更は GenU 標準にないカスタマイズを含むため、`main` との差分管理に注意。

## 将来の改善要望

- **自分がアクセス可能なデータはすぐに把握できるようにしたい**
  - ログイン後、自分が所属するグループに基づいてアクセス可能な DB/テーブルの一覧を即座に確認できる UI またはエージェント応答を提供する。
  - 例: AgentCore ユースケースを開いた時点で「あなたは tax_db にアクセスできます」等のガイダンスを表示する、またはエージェントに「何のデータにアクセスできる？」と聞くと即答できるようにする。

- **エージェントに想定タスクフローを理解させたい**
  - ユーザーがエージェントと対話する際の典型的なタスクフローをシステムプロンプトやツール説明に組み込み、エージェントが適切にガイドできるようにする。
  - 想定タスクフロー:
    1. **カタログを見る**: 「どんなデータがあるか教えて」→ エージェントが Glue カタログから DB/テーブル一覧・スキーマを取得して提示
    2. **データの中身を確認する（承認済みユーザー）**: 「このテーブルのサンプルを見せて」→ Athena で `SELECT * ... LIMIT 10` 等を実行して結果を提示
    3. **分析クエリを実行する**: 「月別の集計を出して」→ エージェントがクエリを組み立てて実行、結果を整形して回答
    4. **アクセスできないデータへのリクエストを行う**: 「生活保護データを見たい」→ エージェントがアクセス権がないことを検知し、`request_data_access` ツールで申請を実行。申請内容（対象DB/テーブル・理由）をユーザーとの対話から収集する
    5. **申請状況の確認**: 「申請の状況は？」→ 現在は SNS 通知のみで履歴管理なし。将来的には DynamoDB に申請履歴を記録し、エージェントが状況を回答できるようにする
    6. **権限取得後の再利用**: 承認後に再ログイン → エージェントが新たにアクセス可能になったデータを認識し、分析を開始できる
  - エージェントは各ステップで以下を判断する:
    - ユーザーの現在の権限（cognito:groups）で実行可能か
    - 権限不足の場合、申請フローに誘導すべきか
    - どのツール（カタログ参照 / クエリ実行 / 申請通知）を使うべきか

- **クエリ結果のグラフ表示最適化**
  - Athena クエリ結果を表形式だけでなく、適切なグラフ（棒グラフ、折れ線グラフ、円グラフ等）で可視化できるようにする。
  - 最適化の方針:
    - エージェントがクエリ結果のデータ構造（時系列、カテゴリ別集計、比率等）を判断し、最適なグラフ種別を自動選択する
    - フロントでのレンダリング: Mermaid / Chart.js / Recharts 等を活用し、チャット内にインラインでグラフを描画する
    - 大量データの場合はサマリ（上位N件、集約結果）に絞ってから可視化し、レスポンス速度を維持する
    - ユーザーが「棒グラフで見せて」「時系列で推移を見たい」等の指示でグラフ種別を切り替えられるようにする
  - 想定フロー:
    1. ユーザー: 「月別の税収推移をグラフで見せて」
    2. エージェント: クエリ実行 → 結果を折れ線グラフとして描画用データに変換 → フロントに渡す
    3. フロント: チャット応答内にグラフをインライン描画
