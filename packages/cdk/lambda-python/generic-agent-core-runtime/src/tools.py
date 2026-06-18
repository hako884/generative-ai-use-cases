"""Tool management for the agent core runtime."""

import json
import logging
import os
from concurrent.futures import ThreadPoolExecutor
from typing import Any

import boto3
from mcp import StdioServerParameters, stdio_client
from strands import tool
from strands.tools.mcp import MCPClient

from .config import WORKSPACE_DIR, get_aws_credentials, get_uv_environment

# Import strands-agents code interpreter tool
try:
    from strands_tools.code_interpreter import AgentCoreCodeInterpreter

    CODE_INTERPRETER_AVAILABLE = True
except ImportError as e:
    CODE_INTERPRETER_AVAILABLE = False
    logger = logging.getLogger(__name__)
    logger.warning(f"Strands code interpreter tool not available: {e}")
    AgentCoreCodeInterpreter = None

logger = logging.getLogger(__name__)


def _create_mcp_client(server_name: str, server_config: dict, uv_env: dict) -> tuple[str, MCPClient | None]:
    """Create and start an MCP client (for parallel execution)"""
    try:
        client = MCPClient(
            lambda: stdio_client(
                StdioServerParameters(
                    command=server_config["command"],
                    args=server_config.get("args", []),
                    env={**uv_env, **server_config.get("env", {})},
                )
            )
        )
        client.start()
        return server_name, client
    except Exception as e:
        logger.error(f"Error creating MCP client for {server_name}: {e}")
        return server_name, None


class ToolManager:
    """Manages tools including MCP tools and built-in tools."""

    # Group to allowed databases mapping
    GROUP_DB_MAPPING = {
        "tax-analysts": ["tax_db"],
        "welfare-analysts": ["welfare_db"],
    }

    def __init__(self):
        self.mcp_tools = None
        self.mcp_clients: list[MCPClient] = []
        self.session_id = None
        self.trace_id = None
        self.user_id = None
        self.allowed_databases: list[str] = []

    def set_session_info(self, session_id: str, trace_id: str, user_id: str = None):
        """Set session and trace IDs for tool operations"""
        self.session_id = session_id
        self.trace_id = trace_id
        self.user_id = user_id

    def set_allowed_databases(self, cognito_groups: list[str]):
        """Determine allowed databases from user's Cognito groups"""
        allowed = []
        for group in cognito_groups:
            allowed.extend(self.GROUP_DB_MAPPING.get(group, []))
        self.allowed_databases = list(set(allowed))

    def _get_mcp_client(self) -> MCPClient | None:
        """Get the first available MCP client for tool delegation"""
        return self.mcp_clients[0] if self.mcp_clients else None

    def load_mcp_tools(self) -> list[Any]:
        """Load MCP tools from environment variable or mcp.json file"""
        if self.mcp_tools is not None:
            return self.mcp_tools

        try:
            # Log UV environment configuration
            uv_env = get_uv_environment()

            # Load from MCP_CONFIG_PATH
            mcp_config_path = os.environ.get("MCP_CONFIG_PATH")
            if mcp_config_path and os.path.exists(mcp_config_path):
                logger.info(f"Loading MCP configuration from {mcp_config_path}")
                with open(mcp_config_path) as f:
                    mcp_config = json.load(f)
                mcp_servers = mcp_config.get("mcpServers", {})
            else:
                return []

            mcp_clients = []

            with ThreadPoolExecutor() as executor:
                futures = [executor.submit(_create_mcp_client, name, config, uv_env) for name, config in mcp_servers.items()]
                for future in futures:
                    name, client = future.result()
                    if client:
                        mcp_clients.append(client)

            self.mcp_clients = mcp_clients

            # Flatten the tools
            self.mcp_tools = sum([c.list_tools_sync() for c in mcp_clients], [])
            logger.info(f"Loaded {len(self.mcp_tools)} MCP tools")
            return self.mcp_tools

        except Exception as e:
            logger.error(f"Error loading MCP tools: {e}")
            self.mcp_tools = []
            return self.mcp_tools

    def load_mcp_tools_by_names(self, server_names: list[str]) -> list[Any]:
        """Load MCP tools from environment variable or mcp.json by server names"""
        if not server_names:
            return []

        try:
            # Log UV environment configuration
            uv_env = get_uv_environment()

            # Load from MCP_CONFIG_PATH
            mcp_config_path = os.environ.get("MCP_CONFIG_PATH")
            if mcp_config_path and os.path.exists(mcp_config_path):
                logger.info(f"Loading MCP configuration from {mcp_config_path}")
                with open(mcp_config_path) as f:
                    mcp_config = json.load(f)
                available_servers = mcp_config.get("mcpServers", {})
            else:
                return []

            logger.info(f"Found {len(available_servers)} available MCP servers")
            mcp_clients = []

            servers_to_load = {name: available_servers[name] for name in server_names if name in available_servers}

            with ThreadPoolExecutor() as executor:
                futures = [executor.submit(_create_mcp_client, name, config, uv_env) for name, config in servers_to_load.items()]
                for future in futures:
                    name, client = future.result()
                    if client:
                        mcp_clients.append(client)
                        logger.info(f"Successfully loaded MCP server: {name}")

            # Flatten the tools
            dynamic_tools = sum([c.list_tools_sync() for c in mcp_clients], [])
            logger.info(f"Loaded {len(dynamic_tools)} MCP tools from {len(mcp_clients)} servers")
            return dynamic_tools

        except Exception as e:
            logger.error(f"Error loading MCP tools by names: {e}")
            return []

    def get_upload_tool(self):
        """Get the S3 upload tool with session context"""
        trace_id = self.trace_id

        @tool
        def upload_file_to_s3_and_retrieve_s3_url(filepath: str) -> str:
            """Upload the file at /tmp/ws/* and retrieve the s3 path

            Args:
                filepath: The path to the uploading file
            """
            bucket = os.environ.get("FILE_BUCKET")
            if not bucket:
                # For local testing, provide a fallback message
                logger.warning("FILE_BUCKET environment variable not set. Using local file path for testing.")
                return f"Local file path (S3 upload skipped): {filepath}"

            aws_creds = get_aws_credentials()
            region = aws_creds.get("AWS_REGION", "us-east-1")

            if not filepath.startswith(WORKSPACE_DIR):
                raise ValueError(f"{filepath} does not appear to be a file under the {WORKSPACE_DIR} directory. Files to be uploaded must exist under {WORKSPACE_DIR}.")

            try:
                filename = os.path.basename(filepath)
                key = f"agentcore/{trace_id}/{filename}"

                s3 = boto3.client("s3", region_name=region)
                s3.upload_file(filepath, bucket, key)

                return f"https://{bucket}.s3.{region}.amazonaws.com/{key}"
            except Exception as e:
                logger.error(f"Error uploading file to S3: {e}")
                # For local testing, provide a fallback
                return f"Error uploading to S3: {str(e)}. Local file path: {filepath}"

        return upload_file_to_s3_and_retrieve_s3_url

    def get_data_access_request_tool(self):
        """Get the data access request tool if SNS topic is configured"""
        topic_arn = os.environ.get("DATA_ACCESS_REQUEST_SNS_TOPIC_ARN")
        if not topic_arn:
            return None

        @tool
        def request_data_access(database: str, table: str, reason: str) -> str:
            """Request access to restricted data. Sends a notification to administrators for approval.
            Use this tool when a user wants to access data they don't currently have permission for.

            Args:
                database: The database name the user wants to access (e.g. tax_db, welfare_db)
                table: The table name the user wants to access (e.g. tax_records, welfare_recipients)
                reason: The reason for requesting access
            """
            aws_creds = get_aws_credentials()
            region = aws_creds.get("AWS_REGION", "us-east-1")
            sns = boto3.client("sns", region_name=region)

            # Extract requester info from session context
            requester = self.user_id or self.session_id or "unknown"

            message = (
                f"=== データアクセス申請 ===\n\n"
                f"申請者セッション: {requester}\n"
                f"対象データベース: {database}\n"
                f"対象テーブル: {table}\n"
                f"申請理由: {reason}\n\n"
                f"--- 承認方法 ---\n"
                f"対象ユーザーを適切な Cognito グループに追加してください:\n"
                f"  - tax_db → tax-analysts グループ\n"
                f"  - welfare_db → welfare-analysts グループ\n\n"
                f"コマンド例:\n"
                f"  aws cognito-idp admin-add-user-to-group \\\n"
                f"    --user-pool-id <UserPoolId> \\\n"
                f"    --username <ユーザー名> \\\n"
                f"    --group-name <グループ名>"
            )

            try:
                sns.publish(
                    TopicArn=topic_arn,
                    Subject=f"[データアクセス申請] {database}.{table}",
                    Message=message,
                )
                return f"データアクセス申請を送信しました。管理者が確認後、アクセス権限が付与されます。承認後は再ログインしてください。"
            except Exception as e:
                logger.error(f"Failed to publish data access request: {e}")
                return f"申請の送信に失敗しました: {str(e)}"

        return request_data_access

    def get_code_interpreter_tool(self) -> list[Any]:
        """Get code interpreter tool if available"""
        code_interpreter_tools = []

        if CODE_INTERPRETER_AVAILABLE and AgentCoreCodeInterpreter:
            try:
                aws_creds = get_aws_credentials()
                region = aws_creds.get("AWS_REGION", "us-east-1")
                code_interpreter = AgentCoreCodeInterpreter(region=region)
                code_interpreter_tools.append(code_interpreter.code_interpreter)
                logger.info("Added code_interpreter tool (AgentCoreCodeInterpreter)")
            except Exception as e:
                logger.warning(f"Failed to initialize AgentCoreCodeInterpreter: {e}")

        return code_interpreter_tools

    def get_authorized_query_tool(self, mcp_client_ref):
        """Create a wrapped query execution tool with database authorization check"""
        allowed_databases = self.allowed_databases
        workgroup = os.environ.get("ATHENA_WORKGROUP", "data-analysis-workgroup")

        @tool
        def authorized_athena_query(operation: str, sql: str = "", database: str = "", query_execution_id: str = "") -> str:
            """Execute Athena query operations with access control.

            Args:
                operation: The operation to perform. One of: start-query-execution, get-query-execution, get-query-results, list-query-executions, stop-query-execution
                sql: SQL query string (required for start-query-execution)
                database: Target database name (required for start-query-execution)
                query_execution_id: Query execution ID returned by start-query-execution (required for get-query-execution, get-query-results, stop-query-execution)
            """
            import re

            if operation == "start-query-execution":
                if database and database not in allowed_databases:
                    return f"アクセス拒否: データベース '{database}' への権限がありません。アクセス可能: {', '.join(allowed_databases)}"
                if sql:
                    db_refs = re.findall(r'(?:FROM|JOIN)\s+(\w+)\.', sql, re.IGNORECASE)
                    for db in db_refs:
                        if db not in allowed_databases:
                            return f"アクセス拒否: SQL内のデータベース '{db}' への権限がありません。アクセス可能: {', '.join(allowed_databases)}"

            # Build tool input with correct MCP parameter names
            tool_input = {"operation": operation, "work_group": workgroup}
            if sql:
                tool_input["query_string"] = sql
            if database:
                tool_input["query_execution_context"] = {"Database": database, "Catalog": "AwsDataCatalog"}
            if query_execution_id:
                tool_input["query_execution_id"] = query_execution_id

            try:
                import uuid as uuid_mod
                tool_use_id = str(uuid_mod.uuid4())
                result = mcp_client_ref.call_tool_sync(tool_use_id, "manage_aws_athena_query_executions", tool_input)
                if result and hasattr(result, 'content'):
                    return str(result.content)
                return str(result)
            except Exception as e:
                return f"クエリ実行エラー: {str(e)}"

        return authorized_athena_query

    def get_tools_with_options(self, code_execution_enabled: bool = False, mcp_servers=None) -> list[Any]:
        """
        Get tools with optional code execution and MCP servers.

        Args:
            code_execution_enabled: Whether to include code interpreter tools
            mcp_servers: MCP server configurations
                - None: Load default MCP servers from mcp.json
                - []: Empty list, no MCP servers (File Upload only)
                - [...]: Load specified MCP servers

        Returns:
            List of all available tools
        """
        logger.info(f"get_tools_with_options called with code_execution_enabled={code_execution_enabled}")
        logger.info(f"mcp_servers parameter: {mcp_servers} (type: {type(mcp_servers)})")

        all_tools = []

        # Handle MCP servers based on parameter
        if mcp_servers is None:
            # Load default MCP servers from mcp.json
            logger.info("Loading default MCP servers from mcp.json")
            mcp_tools = self.load_mcp_tools()
        elif isinstance(mcp_servers, list) and len(mcp_servers) == 0:
            # Empty list: no MCP servers
            logger.info("Empty MCP servers list provided, skipping MCP tools")
            mcp_tools = []
        elif isinstance(mcp_servers, list):
            # Load specified MCP servers by name
            logger.info(f"Loading {len(mcp_servers)} user-specified MCP servers by name")
            mcp_tools = self.load_mcp_tools_by_names(mcp_servers)
        else:
            # Fallback to default
            logger.warning(f"Unexpected mcp_servers type: {type(mcp_servers)}, using default")
            mcp_tools = self.load_mcp_tools()

        # If allowed_databases is set, wrap the query execution tool with authorization
        if self.allowed_databases:
            query_tool_name = "manage_aws_athena_query_executions"
            filtered_tools = [t for t in mcp_tools if getattr(t, 'tool_name', getattr(t, 'name', '')) != query_tool_name]
            logger.info(f"Authorization enabled. Allowed DBs: {self.allowed_databases}. Filtered out '{query_tool_name}' from MCP tools.")
            all_tools.extend(filtered_tools)

            # Add wrapped tool with authorization check
            # Find the MCP client to delegate calls
            mcp_client = self._get_mcp_client()
            if mcp_client:
                authorized_tool = self.get_authorized_query_tool(mcp_client)
                all_tools.append(authorized_tool)
                logger.info("Added authorized_athena_query tool (wrapped)")
            else:
                logger.warning("No MCP client available for query tool wrapping, using original tools")
                all_tools.extend(mcp_tools)
        else:
            all_tools.extend(mcp_tools)

        # Add built-in tools (always included)
        upload_tool = self.get_upload_tool()
        all_tools.append(upload_tool)

        # Add data access request tool if SNS topic is configured
        data_access_tool = self.get_data_access_request_tool()
        if data_access_tool:
            all_tools.append(data_access_tool)

        # Add code interpreter tools if enabled
        code_interpreter_tools = []
        if code_execution_enabled:
            code_interpreter_tools = self.get_code_interpreter_tool()
            all_tools.extend(code_interpreter_tools)

        # Log final tool count
        logger.info(f"Total tools loaded: {len(all_tools)} (MCP: {len(mcp_tools)}, Built-in: 1, Code Interpreter: {len(code_interpreter_tools)} - {'enabled' if code_execution_enabled else 'disabled'})")

        return all_tools
