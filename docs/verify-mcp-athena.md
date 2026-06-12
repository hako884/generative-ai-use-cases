# Agent Builder × Data Processing MCP で Athena 分析を検証する手順

ブランチ: `verify/mcp-chat`

## ゴール

GenU の Agent Builder（AgentCore Runtime）から AWS 公式の **Data Processing MCP Server**
（`awslabs.aws-dataprocessing-mcp-server`）を使って Amazon Athena にクエリを実行し、
税データ／生活保護データを横断分析できることを検証する。

将来的には「部署（グループ）ごとにアクセスできるデータ（S3 バケット）を分離する」ことを目指すが、
本ドキュメントでは **段階的アプローチの第 1 段階（まず動かす。権限分離は後回し）** を対象とする。

---

## 前提・調査済みの事実（コード確認済み）

GenU のコードを確認した結果、以下が分かっている。

### MCP チャット vs Agent チャット（Agent Builder）

| 観点         | MCP チャット              | Agent チャット (Agent Builder)                           |
| ------------ | ------------------------- | -------------------------------------------------------- |
| MCP 構成     | `mcp.json` 固定・全員共通 | エージェント定義ごとに `mcpServers` を選択               |
| ユーザー識別 | リクエストに無し          | `userId` がリクエストに含まれる                          |
| 永続化       | しない                    | DynamoDB にユーザー単位で保存（`id: agent#{userId}`）    |
| 可視性制御   | 無し                      | `isPublic` で公開/非公開（デフォルト非公開＝作成者のみ） |
| 実行基盤     | 単一 Lambda               | AgentCore Runtime（Generic / AgentBuilder）              |
| MCP 選択 UI  | 無し                      | あり（`MCPServerManager`）                               |

→ ユーザー単位の切り替え要件には **Agent Builder の方が適している** ため、こちらで検証する。

### Agent Builder の MCP 起動の仕組み

- 実行時、エージェント定義の `mcpServers`（サーバー名リスト）が
  `tools.py` の `load_mcp_tools_by_names()` に渡り、**選択されたサーバーのみ起動**する。
- 利用可能なサーバーは `MCP_CONFIG_PATH`（=`mcp-configs/agent-builder/mcp.json`）に定義。
- `metadata.category` / `metadata.description` がフロントの選択 UI に表示される。

### Runtime とアクセス制御に関する重要な事実

- **エージェントごとに Runtime は作られない**。デプロイ時に作る共有 Runtime
  （Generic / AgentBuilder の最大 2 つ）を全エージェント・全ユーザーが使い回す。
  エージェントは DynamoDB のレコードに過ぎない。
- **AgentCore 実行ロールは全 Runtime / 全エージェント共通**。
  → ここに Athena 権限を足すと、技術的には全ユーザーが Athena に到達しうる。
- **`isPublic: false` は「見た目（一覧表示）の分離」だけ**で、IAM 権限の分離ではない。
- Runtime の呼び出し可否（`bedrock-agentcore:InvokeAgentRuntime`）は
  Cognito Identity Pool の **`authenticatedRole`（全ログインユーザー共通の単一ロール）** に
  付与されている（`agent-core.ts` の `grantInvokePermissions`）。
- GenU は **Cognito グループによる認可を行っていない**
  （`RoleMapping` 未使用、`cognito:groups` はサンプルがコメントアウト状態）。

### 第 2 段階（アクセスガバナンス）の方針（詳細は後述の「第 2 段階 詳細設計」を参照）

採用するモデル: **「データカタログ（メタデータ）は全員参照可。実データへのアクセスは申請制」**

- **カタログ参照（全員可）**: Glue/Athena のメタデータ（DB 一覧・テーブル一覧・スキーマ）は
  全ログインユーザーが参照できる。Agent は「カタログを読む Action」を標準で持つ。
- **実データアクセス（申請制）**: 実レコードの参照（Athena クエリ実行＋結果取得）は、
  管理者への申請が必要。ユーザーが申請すると **管理者にメール通知**（SES または SNS）が飛ぶ。
- 申請後の実権限付与（対象バケットへのアクセス許可）は、第 1 段階で設計した
  「部署ごとのバケット/DB 分離」を土台に、グループ追加等で行う。
- SES / SNS とも ap-northeast-1 で利用可能（確認済み）。

本ドキュメントでは第 1 段階（カタログ＋データ両方が動く検証）を先に実施し、
第 2 段階でカタログ／データの権限分離と申請通知の仕組みを実装する。

### Data Processing MCP の仕様（公式ドキュメント確認済み）

- パッケージ: `awslabs.aws-dataprocessing-mcp-server`（`uvx` で起動）。Athena / Glue / EMR 対応。
- Athena クエリ実行（`start-query-execution` / `stop-query-execution`）には **`--allow-write`** が必要。
- クエリ結果の中身取得（`get-query-results`）には **`--allow-sensitive-data-access`** が必要。
  → Athena にクエリを打って結果を見るには **両フラグが必要**。
- AWS 認証情報は実行ロールのものが環境変数経由で MCP 子プロセスに渡る。
- 必要 IAM（読み取り）: `athena:*`(参照系), `glue:Get*`, `cloudwatch`/`logs` 一部, `sts:GetCallerIdentity` 等。
  クエリ実行には `athena:StartQueryExecution`/`StopQueryExecution`、結果・対象データの S3 アクセスが追加で必要。

### リージョン

- AgentCore は **ap-northeast-1（東京）で利用可能**（Runtime / Code Interpreter 含む。公式確認済み）。
- 方針: **`modelRegion` を ap-northeast-1 に統一**し、AgentCore / Athena / データもすべて東京に置く。

---

## 検証データ設計（案イ：紐づけ分析向け）

完全な**架空データ**。税データと生活保護データで同一人物（`person_id` / `name` / `address`）が
紐づくよう作成し、JOIN 分析を可能にする。

- 共通人物マスタ: 1000 人（`person_id` = `P000001`〜`P001000`、`name`、`address`）
- **税データ** `tax_db.tax_records`: 1000 件（全員）
  - カラム: `person_id, name, address, fiscal_year, income, tax_amount`
- **生活保護データ** `welfare_db.welfare_recipients`: 1000 人のうち**一部のみ**（案イ。例: 約 600 件）
  - カラム: `person_id, name, address, household_size, monthly_benefit, start_date`
- 想定分析例: 「税申告者のうち生活保護受給者を抽出」「両者を `person_id` で JOIN」

### S3 / Glue 構成（部署ごとに分離。第 2 段階の権限分離に流用可能）

```
S3 バケット:
  tax-data-{accountId}-ap-northeast-1        … 税データ
  welfare-data-{accountId}-ap-northeast-1    … 生活保護データ
  athena-query-results-{accountId}-ap-northeast-1 … Athena クエリ結果出力

Glue データベース:
  tax_db      → tax バケットを参照（テーブル: tax_records）
  welfare_db  → welfare バケットを参照（テーブル: welfare_recipients）
```

すべて ap-northeast-1、パブリックアクセスブロック有効。

---

## 手順

### ステップ 0: ブランチ（完了済み）

`main` から `verify/mcp-chat` を作成済み。

### ステップ 1: modelRegion を ap-northeast-1 に統一 ← 今ここ

対象: `packages/cdk/cdk.json`

```jsonc
"modelRegion": "ap-northeast-1",
```

**要確認（重要）**: 現在の `modelIds` はクロスリージョン推論プロファイル。

```
global.anthropic.claude-sonnet-4-6
global.anthropic.claude-opus-4-8
global.anthropic.claude-opus-4-7
global.anthropic.claude-opus-4-6-v1
global.anthropic.claude-haiku-4-5-20251001-v1:0
global.amazon.nova-2-lite-v1:0
us.deepseek.r1-v1:0
```

- `global.*` プロファイルはグローバルなので東京でも利用可能と想定されるが、
  `us.deepseek.r1-v1:0`（US プロファイル）は **ap-northeast-1 では使えない可能性が高い**。
- `imageGenerationModelIds` / `videoGenerationModelIds` / `speechToSpeechModelIds` も
  東京リージョンでの提供有無を確認し、使えないものは外す or 差し替える必要がある。
- **TODO**: 東京リージョンで利用可能なモデル/推論プロファイルを確認し、`modelIds` を精査する。
  併せて Bedrock コンソールで対象モデルの **モデルアクセスを東京リージョンで有効化** する。

### ステップ 2: 検証データ作成（boto3 スクリプトで一括実行）

`run_script` で以下を ap-northeast-1 に作成:

1. S3 バケット 3 つ作成（パブリックアクセスブロック有効）
2. 共通人物マスタ 1000 人を生成 → 税 CSV（1000 件）・生活保護 CSV（約 600 件）を作成しアップロード
3. Glue データベース `tax_db` / `welfare_db` とテーブル作成
4. Athena で動作確認（単純 SELECT ＋ 2 テーブル JOIN のサンプルクエリ）
   - Athena ワークグループのクエリ結果出力先を `athena-query-results-*` に設定

### ステップ 3: GenU の Agent Builder / AgentCore 有効化

対象: `packages/cdk/cdk.json`

```jsonc
"agentBuilderEnabled": true,
"agentCoreRegion": "ap-northeast-1",
"createGenericAgentCoreRuntime": false   // Runtime は 1 つでよい（AgentBuilder Runtime のみ作成）
```

- `agent-core-stack.ts` の条件 `createGenericAgentCoreRuntime || agentBuilderEnabled` により、
  `agentBuilderEnabled: true` だけで AgentBuilder Runtime は作成される。
- Generic Runtime は不要なので `createGenericAgentCoreRuntime: false` のまま。

### ステップ 4: Data Processing MCP を Agent Builder の mcp.json に追加

対象: `packages/cdk/lambda-python/generic-agent-core-runtime/mcp-configs/agent-builder/mcp.json`

```jsonc
"awslabs.aws-dataprocessing-mcp-server": {
  "command": "uvx",
  "args": [
    "awslabs.aws-dataprocessing-mcp-server@latest",
    "--allow-write",
    "--allow-sensitive-data-access"
  ],
  "metadata": {
    "category": "AWS",
    "description": "Query Athena and manage Glue/EMR data processing"
  }
}
```

### ステップ 5: AgentCore 実行ロールに Athena / Glue / S3 権限を追加

対象: `packages/cdk/lib/construct/generic-agent-core.ts` の `configureRolePermissions`

- 公式 Read-Only ポリシー（`athena:` 参照系, `glue:Get*`, `cloudwatch`/`logs` 一部, `sts:GetCallerIdentity`）
- Athena クエリ実行: `athena:StartQueryExecution`, `athena:StopQueryExecution`
- S3: 税/生活保護/結果出力バケットへの `s3:GetObject` / `s3:PutObject`（結果のみ）/
  `s3:ListBucket` / `s3:GetBucketLocation`
- 第 1 段階（検証）では `Resource: "*"` で広めに付与してもよいが、
  第 2 段階の権限分離を見据え、**最初から対象バケット/ワークグループに絞る**ことも可能（要相談）。

### ステップ 6: デプロイ

```bash
npm run cdk:deploy
```

- AgentCore Runtime 作成・IAM 権限変更を伴う（約 20 分、課金あり）。

### ステップ 7: 動作確認

1. GenU にログイン → Agent Builder で「Athena 分析エージェント」を作成。
2. MCP サーバー選択で `awslabs.aws-dataprocessing-mcp-server` を選択。
3. `isPublic: false`（非公開）で作成。
4. プロンプト例:
   - 「`tax_db.tax_records` のレコード件数を教えて」
   - 「税データと生活保護データを `person_id` で JOIN して、生活保護を受給している
     納税者の一覧と人数を出して」
5. Athena でクエリが実行され、結果が返ることを確認。

---

## 未確定事項 / 要レビュー項目

1. **`modelIds` の精査**: 東京リージョンで使えるモデル/推論プロファイルへの見直し。
   `us.deepseek.r1-v1:0` など US 限定プロファイルの扱い。画像/動画/音声モデルの東京提供有無。
2. **Bedrock モデルアクセス**: 東京リージョンで対象モデルのアクセス有効化が必要。
3. **IAM スコープ**: 第 1 段階で `Resource: "*"` 広め付与か、最初から絞るか。
4. **Athena ワークグループ**: 既定（primary）を使うか、検証用ワークグループを新規作成するか。
5. **データ件数の最終確認**: 生活保護データの「一部」を何件にするか（暫定 600 件）。

---

## 第 2 段階 詳細設計（カタログ全員参照 ＋ データアクセス申請制）

第 1 段階で「Athena 分析が動く」ことを確認した後に着手する。
採用するアクセスガバナンスモデルは次のとおり。

- **データカタログ（メタデータ）は全員参照可**: どの DB / テーブルが存在し、どんなスキーマかは
  全ログインユーザーが見られる。これにより「どんなデータがあるか」を誰でも把握できる。
- **実データへのアクセスは申請制**: 実レコードの参照（Athena クエリ実行＋結果取得）は、
  デフォルトでは不可。ユーザーが申請すると **管理者にメール通知**が飛び、承認されて初めて
  対象データにアクセスできるようになる。
- これは「メタデータは開示、実データはガバナンス下」という一般的なデータガバナンスパターン。

### カタログ参照とデータ参照の権限境界（Data Processing MCP のツール単位）

Data Processing MCP のツールは、必要権限により以下のように分離できる。これが本設計の土台。

| 区分             | ツール / 操作                                                                                                                                                                         | 必要権限                                                                                                                                                                                                                                                    | 誰が使える                   |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| **カタログ参照** | `manage_aws_athena_databases_and_tables`（get-database, get-table-metadata, list-databases, list-table-metadata）、`manage_aws_athena_data_catalogs`（list/get）、Glue の get/list 系 | `glue:Get*`/`glue:List*`、`athena:GetDatabase`/`ListTableMetadata`/`ListDatabases`/`GetTableMetadata`、`athena:ListDataCatalogs`/`GetDataCatalog`、`sts:GetCallerIdentity`。**`--allow-write` 不要・S3 データアクセス不要**                                 | 全員                         |
| **データ参照**   | `manage_aws_athena_query_executions`（start-query-execution, get-query-results, get-query-execution など）                                                                            | `athena:StartQueryExecution`/`StopQueryExecution`/`GetQueryExecution`/`GetQueryResults` ＋ 対象データ S3 の `s3:GetObject`/`s3:ListBucket` ＋ 結果バケットの `s3:PutObject`/`s3:GetObject` ＋ MCP フラグ `--allow-write` ＋ `--allow-sensitive-data-access` | 申請・承認されたユーザーのみ |

→ **カタログ参照系ツールだけを持つ MCP / 実行ロール**を全員が使える Agent として用意し、
データ参照（クエリ実行）の権限は申請・承認された対象にのみ付与する。

### 全体アーキテクチャ

```
[標準（全員）]
  Cognito ユーザー（無所属でも可）
    → 標準 authenticatedRole（カタログ参照 Runtime を Invoke 可）
    → CatalogRuntime
         実行ロール: glue:Get*/List*, athena メタデータ参照, sts のみ（S3 データアクセスなし）
         MCP: Data Processing MCP（--allow-write なし＝カタログ参照ツールのみ実質有効）
         ＋ カスタムツール request_data_access（申請＝管理者へメール通知）

[申請・承認後（データアクセス可）]
  対象ユーザーを部署グループ（tax-analysts 等）に追加
    → グループ専用 authenticatedRole（対象データ Runtime を Invoke 可）
    → 部署データ Runtime（例: TaxDataRuntime）
         実行ロール: 対象バケット + 対象 Glue DB + 結果バケット ＋ Athena クエリ実行
         MCP: Data Processing MCP（--allow-write, --allow-sensitive-data-access）
```

ポイント:

- カタログ参照は標準ロールで全員可能（申請不要）。
- データ参照 Runtime の Invoke 権限は、部署グループ専用ロールにのみ付与（第 1 段階の
  部署別バケット/DB 分離をそのまま活用）。
- 「誰がどの実データにアクセスできるか」は Cognito グループ＝管理者の承認操作で制御。

### データアクセス申請＝メール通知の仕組み

GenU 標準にはない新規実装。Agent のチャット体験に溶け込む **案 2（カスタムツール方式）** を推奨。

**案 2: Agent のカスタムツール `request_data_access`（推奨）**

- `tools.py` に Strands の `@tool` として実装（既存の `upload_file_to_s3_and_retrieve_s3_url`
  と同じパターン）。
- ユーザーが「税データにアクセスしたい」と言うと、Agent がこのツールを呼び、申請内容
  （申請者の `user_id` / email、対象 DB・テーブル、理由）を **SES または SNS で管理者へメール送信**。
- 申請履歴を DynamoDB に記録（任意。承認管理に使う）。
- CatalogRuntime の実行ロールに `ses:SendEmail`（または `sns:Publish`）権限を付与。
- 管理者はメールを見て、対象ユーザーを Cognito グループに追加（＝承認）。

**案 1: GenU に申請フォーム／API を追加（代替）**

- フロントに申請フォーム → API Lambda → SES/SNS で通知 → DynamoDB に記録。
- チャット外の明示的な申請 UI が欲しい場合に選択。実装範囲が広い。

**メール送信サービスの選択**

- **SES**: 任意の本文を整形して特定アドレスへ送信。送信元/宛先の検証（サンドボックス解除）が必要。
  申請内容を読みやすいメールにできる。SES は ap-northeast-1 で利用可（確認済み）。
- **SNS**: トピックに Publish → サブスクライブした管理者メールへ配信。セットアップが簡単。
  本文整形の自由度は SES より低い。SNS は ap-northeast-1 で利用可（確認済み）。
- 申請の通知だけなら **SNS トピック（管理者メールをサブスクライブ）が最小実装**。
  整形メールや将来の自動化を見据えるなら SES。

### 想定する運用フロー

1. ユーザーがサインアップ（無所属）。ログイン後、CatalogRuntime で**カタログは自由に参照可能**。
2. ユーザーが実データを見たい → Agent に依頼 → `request_data_access` ツールが発火 →
   **管理者にメール通知**（申請者・対象・理由）。
3. 管理者がメールを確認し、妥当なら対象ユーザーを Cognito の部署グループに追加（承認）。
4. ユーザーが再ログイン（トークン更新）→ 部署データ Runtime を使えるようになり、実データにクエリ可能。
5. 権限剥奪はグループから外す（再ログインで反映）。

- グループ操作は GenU 画面外（Cognito コンソール / CLI `admin-add-user-to-group`）。
  画面内で承認したい場合は管理 UI の追加実装が別途必要。

### 必要な実装・変更箇所

| #   | 対象                                                                       | 変更内容                                                                                                                                          |
| --- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `mcp-configs/catalog/mcp.json`（新規）                                     | カタログ参照用 Data Processing MCP（`--allow-write` なし）。全員用                                                                                |
| 2   | `mcp-configs/<dept>/mcp.json`（新規）                                      | 部署データ参照用 Data Processing MCP（`--allow-write`, `--allow-sensitive-data-access`）                                                          |
| 3   | `packages/cdk/lib/construct/generic-agent-core.ts`（または新規 construct） | CatalogRuntime（メタデータ読み取りのみ＋`ses:SendEmail`/`sns:Publish`）と、部署データ Runtime（対象バケット/DB のみ）を作成。それぞれ別実行ロール |
| 4   | `packages/cdk/lambda-python/generic-agent-core-runtime/src/tools.py`       | カスタムツール `request_data_access` を追加（SES/SNS でメール通知）。CatalogRuntime のツールに含める                                              |
| 5   | 通知基盤（CDK）                                                            | SNS トピック（管理者メールをサブスクライブ）または SES（送信元/宛先検証）。管理者メールアドレスを `cdk.json` パラメータ化                         |
| 6   | `packages/cdk/lib/construct/auth.ts`                                       | Cognito グループ（`tax-analysts` 等）と Identity Pool **RoleMapping**（グループ→専用ロール、Token 方式）                                          |
| 7   | グループ専用ロール（CDK）                                                  | 部署データ Runtime の `bedrock-agentcore:InvokeAgentRuntime` を対応グループロールにのみ付与。標準ロールには CatalogRuntime の Invoke のみ許可     |
| 8   | `packages/cdk/lib/construct/agent-core.ts` の `grantInvokePermissions`     | 現在の「単一 authenticatedRole に全 Runtime」から、ロール別に Invoke 可能な Runtime を出し分ける構成へ変更                                        |
| 9   | フロント `packages/web/src/hooks/useAgentCore.ts` ほか                     | 所属グループ（`cognito:groups`）に応じて利用可能 Runtime / エージェントを出し分け。呼ぶ `agentRuntimeArn` を切替                                  |
| 10  | `packages/cdk/cdk.json`                                                    | 部署一覧、対象バケット ARN、管理者メールアドレス、通知方式（SES/SNS）等のパラメータ追加                                                           |

### 代替案: `agentCoreExternalRuntimes` の活用

- `cdk.json` の `agentCoreExternalRuntimes` で外部作成の AgentCore Runtime を取り込める
  （`agent-core.ts` / `useAgentCore.ts` が対応）。部署データ Runtime をこの経路で持ち込むことも可能。
- メリット: Runtime 作成を GenU 本体の construct 改造と切り離せる。
- デメリット: Runtime のビルド/デプロイを別管理。

### RoleMapping に関する技術的注意

- グループ→ロール割り当ては **Token 方式**（Cognito グループに IAM ロールを紐づけ、
  `cognito:preferred_role`/`cognito:roles` で解決）を推奨。
- グループ変更は **ID トークン更新時に反映**（即時ではない）。承認後はユーザーに再ログインを案内。
- 複数グループ所属時の解決順序（precedence）を設計時に決める。

### 第 2 段階の検証観点

1. 無所属ユーザーが CatalogRuntime で DB/テーブル一覧・スキーマを参照できる（申請不要）。
2. 無所属ユーザーが実データのクエリ（start-query-execution / get-query-results）を試みると
   権限不足で実行できない。
3. `request_data_access` ツールが発火し、**管理者にメール通知が届く**（申請者・対象・理由を含む）。
4. 管理者がユーザーを部署グループに追加 → 再ログイン → 部署データ Runtime で実データにクエリ可能。
5. 部署データ Runtime が対象バケット/DB のみアクセス可（他部署のデータは AccessDenied）。
6. （横断分析を要件にする場合）横断グループのみ両バケットにアクセス可能。

### 第 2 段階の残論点

- 通知方式: SNS（簡易）か SES（整形メール）か。管理者メールアドレスの設定。
- 申請履歴を DynamoDB に記録するか（承認管理・監査用）。
- 承認操作を GenU 画面内で行いたいか（管理 UI 実装の要否）。現状は Cognito 側で手動。
- 横断分析（税 × 生活保護 JOIN）を誰に許可するか。専用グループ/Runtime を作るか。
- グループ粒度（部署単位で十分か）。
- 既存 AgentBuilder Runtime（第 1 段階）を第 2 段階でどう扱うか（CatalogRuntime に
  置き換える / 併存）。
- カタログ参照の範囲: 全 DB を全員に見せてよいか、カタログレベルでも一部制限が要るか。

---

## 注意事項

- 本検証で作成するデータはすべて**架空**。実在の個人情報は使用しない。
- 生活保護データは機微情報を扱う想定の検証だが、内容はダミー。
- 第 1 段階では Athena 権限が AgentCore 実行ロール（全エージェント共通）に付くため、
  **技術的なアクセス分離・申請制はまだ無い**（カタログも実データも権限を持つ全員が参照可能）。
  本番運用前に第 2 段階（カタログ全員参照＋データ申請制）の実装が必要。
- メール通知（SES/SNS）は送信先の検証やサンドボックス解除など初期設定が必要な場合がある。
- 本ブランチの変更は GenU 標準にないカスタマイズを含むため、`main` との差分管理に注意。
