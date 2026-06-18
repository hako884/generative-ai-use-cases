# データ分析エージェント（部署別アクセス制御付き）

## 概要

GenU の AgentCore ユースケース上に、Cognito グループベースの DB レベルアクセス制御付きデータ分析エージェントを構築した。

- **単一 Runtime（DataAnalysisRuntime）** が全部署のデータを扱う
- ユーザーの Cognito グループに基づいて **コード内で動的に認可**
- Data Processing MCP のクエリ実行ツールをラップし、許可外 DB へのクエリを拒否

## アーキテクチャ

```
ユーザー（tax-analysts 所属）
  → JWT Authorizer: cognito:groups に tax-analysts OR welfare-analysts あり → 通過（CONTAINS_ANY）
  → app.py: JWT をデコード → groups=["tax-analysts"]
  → GROUP_DB_MAPPING で変換 → allowed_databases = ["tax_db"]
  → システムプロンプト: 「アクセス可能: tax_db」を動的注入
  → authorized_athena_query ラップツール: DB名チェック後に MCP 元ツールへ委譲
  → welfare_db へのクエリ → 拒否
```

### 呼び出し方式

DataAnalysisRuntime は **JWT 認証**（HTTPS + `Authorization: Bearer <Access Token>`）で呼び出す。AWS SDK の SigV4 認証ではない。

- フロントは `fetch` で直接 Runtime エンドポイントに HTTP リクエストを送信
- Access Token は `fetchAuthSession().tokens?.accessToken?.toString()` で取得
- JWT Authorizer が `client_id` クレームを検証するため、ID Token ではなく **Access Token** を使用
- 既存の IAM 認証 Runtime（AgentBuilder 等）とは `authType: "jwt"` フラグで呼び分け

## 権限制御の構造

| レイヤー                     | 制御する場所              | 仕組み                                                                    |
| ---------------------------- | ------------------------- | ------------------------------------------------------------------------- |
| ① 認可（誰が呼べるか）       | JWT Authorizer            | `cognito:groups` に `tax-analysts` OR `welfare-analysts` が含まれれば通過 |
| ② コード内認可（何の DB か） | `authorized_athena_query` | GROUP_DB_MAPPING → 許可 DB。SQL 内の DB 参照も正規表現で検査              |
| ③ プロンプト制御             | `agent.py`                | アクセス可能 DB を動的注入し LLM 行動を制限                               |
| ④ フロント表示               | `AgentCorePage.tsx`       | アクセス可能 DB をバッジ表示                                              |

## 主要ファイル

| ファイル                                                       | 役割                                                                               |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `packages/cdk/lib/department-runtime-stack.ts`                 | DataAnalysisRuntime + IAM ロール + Cognito グループ + Athena ワークグループ        |
| `packages/cdk/lambda-python/generic-agent-core-runtime/app.py` | JWT デコード → cognito:groups 抽出                                                 |
| `.../src/tools.py`                                             | GROUP_DB_MAPPING、authorized_athena_query ラップツール、MCP ツール差し替えロジック |
| `.../src/agent.py`                                             | システムプロンプトにアクセス可能 DB を動的注入                                     |
| `.../mcp-configs/data-analysis/mcp.json`                       | Data Processing MCP 設定                                                           |
| `packages/web/src/pages/AgentCorePage.tsx`                     | アクセス可能 DB バッジ表示                                                         |
| `packages/web/src/hooks/useUserGroups.ts`                      | Cognito グループ取得フック                                                         |

## GROUP_DB_MAPPING

```python
GROUP_DB_MAPPING = {
    "tax-analysts": ["tax_db"],
    "welfare-analysts": ["welfare_db"],
}
```

部署追加時はここにエントリ追加 + Cognito グループ作成 + IAM ロールに S3 バケット権限追加。

---

## 運用ガイド

### アクセス承認

```bash
aws cognito-idp admin-add-user-to-group \
  --user-pool-id ap-northeast-1_eHGwRA40u \
  --username user@example.com \
  --group-name tax-analysts
```

ユーザーが再ログインすれば `tax_db` にアクセス可能。

### 横断分析（JOIN）の許可

両グループに追加するだけ。`allowed_databases = ["tax_db", "welfare_db"]` となり JOIN 可能。

### 権限剥奪

```bash
aws cognito-idp admin-remove-user-from-group \
  --user-pool-id ap-northeast-1_eHGwRA40u \
  --username user@example.com \
  --group-name tax-analysts
```

### 申請フロー

アクセス権のない DB にクエリ → ラップツールが拒否 → エージェントが `request_data_access` ツールで申請案内 → SNS でメール通知 → 管理者がグループ追加。

### 対応パターン早見表

| ユースケース                                 | 管理者の操作                                                      |
| -------------------------------------------- | ----------------------------------------------------------------- |
| ユーザーに税データのみアクセスさせたい       | `tax-analysts` に追加                                             |
| ユーザーに生活保護データのみアクセスさせたい | `welfare-analysts` に追加                                         |
| 横断分析を許可したい                         | 両グループに追加                                                  |
| 権限を剥奪したい                             | グループから削除                                                  |
| 新しい部署 DB を追加したい                   | GROUP_DB_MAPPING 追加 + Cognito グループ作成 + IAM に S3 権限追加 |

---

## セキュリティ

### 多層防御

| 防御レイヤー                         | 何を防ぐか                                          |
| ------------------------------------ | --------------------------------------------------- |
| JWT Authorizer（CONTAINS_ANY）       | データグループ未所属ユーザーによる Runtime 呼び出し |
| authorized_athena_query ラップツール | 許可外 DB へのクエリ実行                            |
| システムプロンプト注入               | LLM が不必要な DB にクエリしようとすることの抑制    |
| IAM ワークグループ制限               | 指定ワークグループでしかクエリ不可                  |

### 認可の制約

- DB レベルの制御のみ（テーブル/カラム/行レベルは不可）
- Cognito グループベースの設計上、ユーザー個別の細粒度設定は保持できない
- 細粒度制御が必要になった場合は Lake Formation / SageMaker Catalog を検討（Issue 参照）

---

## IAM ロールの権限

| #   | 目的                        | Resource                            |
| --- | --------------------------- | ----------------------------------- |
| 1   | Bedrock モデル呼び出し      | `*`                                 |
| 2   | カタログ参照（Glue/Athena） | `*`                                 |
| 3   | Athena クエリ実行           | `workgroup/data-analysis-workgroup` |
| 4   | S3 データバケット読み取り   | `tax-data-*`, `welfare-data-*`      |
| 5   | S3 結果バケット             | `athena-query-results-*/*`          |
| 6   | SNS 申請通知                | DataAccessRequestTopic ARN          |

---

## テストユーザー

| ユーザー                 | パスワード   | グループ         | アクセス可能 DB |
| ------------------------ | ------------ | ---------------- | --------------- |
| tax-user@example.com     | TestPass123! | tax-analysts     | tax_db          |
| welfare-user@example.com | TestPass123! | welfare-analysts | welfare_db      |
| nogroup-user@example.com | TestPass123! | なし             | なし（403）     |

- User Pool: `ap-northeast-1_eHGwRA40u`
- ログイン URL: `https://d29h0twk1vqifn.cloudfront.net`

---

## 確認コマンド

```bash
# スタック出力
aws cloudformation describe-stacks --stack-name DepartmentRuntimeStack --query 'Stacks[0].Outputs'

# ユーザーのグループ確認
aws cognito-idp admin-list-groups-for-user --user-pool-id ap-northeast-1_eHGwRA40u --username user@example.com

# IAM ロールポリシー
aws iam list-role-policies --role-name <DataAnalysisRuntimeRole名>
```
