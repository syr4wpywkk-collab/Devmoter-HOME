export type RuleLocale = "ja" | "en";
export type RuleExecutionState = "checked" | "unexecuted";

export interface SecurityRuleExplanation {
  ruleId: string;
  purpose: { ja: string; en: string };
  meaning: { ja: string; en: string };
  howToCheck: { ja: string; en: string };
}

export const SECURITY_RULE_CATALOG: Record<string, SecurityRuleExplanation> = {
  SECRET_AWS_ACCESS_KEY: {
    ruleId: "SECRET_AWS_ACCESS_KEY",
    purpose: {
      ja: "クラウドアクセスキーの誤混入を早期に検知します。",
      en: "Detects accidental inclusion of cloud access keys early."
    },
    meaning: {
      ja: "設定ファイルやソースコード内にアクセスキー形式の文字列が見つかりました。",
      en: "An access-key-formatted string was found in configuration or source files."
    },
    howToCheck: {
      ja: "対象箇所がダミー値か実キーかを確認し、不要な場合は削除して環境変数等へ退避します。",
      en: "Verify whether the target is a placeholder or real credential, remove it if unused, and move it to environment configuration."
    }
  },
  SECRET_GITHUB_TOKEN: {
    ruleId: "SECRET_GITHUB_TOKEN",
    purpose: {
      ja: "リポジトリ連携トークンの露出を防止します。",
      en: "Prevents exposure of repository integration tokens."
    },
    meaning: {
      ja: "バージョン管理対象ファイルにトークン形式の文字列が含まれている可能性があります。",
      en: "A token-formatted string may be present in tracked files."
    },
    howToCheck: {
      ja: "対象行を確認し、シークレット管理またはローカル設定ファイルへ移動してください。",
      en: "Inspect the flagged line and move any credential to a secret store or local-only configuration."
    }
  },
  SECRET_PRIVATE_KEY: {
    ruleId: "SECRET_PRIVATE_KEY",
    purpose: {
      ja: "秘密鍵ファイルの誤コミットを防止します。",
      en: "Prevents accidental commits of private key material."
    },
    meaning: {
      ja: "PEM 形式などの秘密鍵ヘッダが検出されました。",
      en: "A private key header such as PEM format was detected."
    },
    howToCheck: {
      ja: "テスト用ダミー鍵でない場合は Git 管理対象から除外し、安全な鍵保管場所へ移します。",
      en: "Unless it is a test fixture, exclude it from version control and store it in a secure key location."
    }
  },
  ENV_FILE_EXPOSED: {
    ruleId: "ENV_FILE_EXPOSED",
    purpose: {
      ja: "環境変数ファイルの公開・誤配置を検知します。",
      en: "Detects exposed or misplaced environment variable files."
    },
    meaning: {
      ja: "ローカル専用の環境設定ファイルが共有領域や公開パスに配置されています。",
      en: "A local-only environment file is placed in a shared or public path."
    },
    howToCheck: {
      ja: "アクセス権と .gitignore の設定を確認し、公開ディレクトリから移動してください。",
      en: "Check file permissions and .gitignore rules, and move the file out of public directories."
    }
  },
  INSECURE_BINDING: {
    ruleId: "INSECURE_BINDING",
    purpose: {
      ja: "ローカルファースト原則に反するネットワーク公開設定を検知します。",
      en: "Detects network binding settings that violate the local-first principle."
    },
    meaning: {
      ja: "サービスがループバック以外のアドレスで待ち受ける設定になっています。",
      en: "A service is configured to listen on a non-loopback address."
    },
    howToCheck: {
      ja: "待ち受けアドレスを 127.0.0.1 / localhost に限定できるか設定を確認してください。",
      en: "Verify whether the bind address can be restricted to 127.0.0.1 / localhost."
    }
  }
};

export function describeSecurityRule(
  ruleId: string,
  locale: RuleLocale,
  executionState: RuleExecutionState
) {
  const entry = SECURITY_RULE_CATALOG[ruleId];
  const statusLabel =
    executionState === "checked"
      ? locale === "ja"
        ? "検査済み"
        : "Checked"
      : locale === "ja"
        ? "未実行"
        : "Not executed";

  if (!entry) {
    return {
      ruleId,
      executionState,
      statusLabel,
      purpose:
        locale === "ja"
          ? "セキュリティ検査ルールに基づく確認項目です。"
          : "Verification item defined by the security check rules.",
      meaning:
        locale === "ja"
          ? "対象箇所が検査ルールの条件に一致しました。"
          : "The target matched the condition of this security rule.",
      howToCheck:
        locale === "ja"
          ? "対象ファイルと設定を確認し、必要に応じてローカル設定へ分離してください。"
          : "Review the target file and configuration, and isolate local settings if needed."
    };
  }

  return {
    ruleId: entry.ruleId,
    executionState,
    statusLabel,
    purpose: entry.purpose[locale],
    meaning: entry.meaning[locale],
    howToCheck: entry.howToCheck[locale]
  };
}
