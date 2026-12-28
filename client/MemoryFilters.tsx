import { type PluginScreenProps, useTranslation } from "@getpaseo/plugin/client";
import { Icon, SettingsSwitch, TextInput } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { MEMORY_KINDS } from "../shared/memory-types";
import { ActionButton } from "./components";
import { memoryTranslations } from "./i18n";

const scopes = ["all", "global", "project", "workspace"] as const;
const kinds = ["all", ...MEMORY_KINDS] as const;

interface MemoryFilters {
  query: string;
  scopeType: (typeof scopes)[number];
  category: (typeof kinds)[number];
  includeInactive: boolean;
}

export const defaultFilters: MemoryFilters = {
  query: "",
  scopeType: "all",
  category: "all",
  includeInactive: false,
};

export function MemoryFilterBar({
  filters,
  onChange,
  theme,
}: {
  filters: MemoryFilters;
  onChange: (filters: MemoryFilters) => void;
  theme: PluginScreenProps["theme"];
}) {
  const { t } = useTranslation(memoryTranslations);
  const [expanded, setExpanded] = useState(false);
  const { query, scopeType, category, includeInactive } = filters;
  const colors = theme.colors;
  const applied: { label: string; clear: () => void }[] = [];
  if (category !== "all") {
    applied.push({
      label: t(`category.${category}`),
      clear: () => onChange({ ...filters, category: "all" }),
    });
  }
  if (includeInactive) {
    applied.push({
      label: t("screen.withHistory"),
      clear: () => onChange({ ...filters, includeInactive: false }),
    });
  }

  return (
    <View style={{ gap: 10 }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 9,
          paddingHorizontal: 11,
          borderRadius: 9,
          borderWidth: 1,
          borderColor: colors.border,
          backgroundColor: colors.surface1,
        }}
      >
        <Icon name="Search" size={16} color={colors.foregroundMuted} />
        <TextInput
          value={query}
          onChangeText={(query) => onChange({ ...filters, query })}
          accessibilityLabel={t("screen.searchPlaceholder")}
          placeholder={t("screen.searchPlaceholder")}
          placeholderTextColor={colors.foregroundMuted}
          clearButtonMode="while-editing"
          style={{ flex: 1, minWidth: 0, color: colors.foreground, paddingVertical: 10, fontSize: 13 }}
        />
      </View>

      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
        {scopes.map((scope) => (
          <ActionButton
            key={scope}
            compact
            label={scope === "all" ? t("common.all") : t(`scope.${scope}`)}
            tone={scopeType === scope ? "primary" : "default"}
            accessibilityState={{ selected: scopeType === scope }}
            theme={theme}
            onPress={() => onChange({ ...filters, scopeType: scope })}
          />
        ))}
        <View style={{ marginLeft: "auto" }}>
          <ActionButton
            compact
            label={t("screen.filters")}
            icon="SlidersHorizontal"
            trailingIcon={expanded ? "ChevronUp" : "ChevronDown"}
            tone={expanded || applied.length > 0 ? "accent" : "default"}
            accessibilityState={{ expanded }}
            theme={theme}
            onPress={() => setExpanded((value) => !value)}
          />
        </View>
      </View>

      {expanded ? (
        <View
          style={{
            borderRadius: 11,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface1,
            paddingHorizontal: 12,
          }}
        >
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              flexWrap: "wrap",
              gap: 5,
              paddingVertical: 10,
              borderBottomWidth: 1,
              borderBottomColor: colors.border,
            }}
          >
            <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
              {t("editor.categoryLabel")}
            </Text>
            {kinds.map((kind) => {
              const selected = category === kind;
              return (
                <Pressable
                  key={kind}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  hitSlop={{ top: 5, bottom: 5 }}
                  onPress={() => onChange({ ...filters, category: kind })}
                  style={{
                    flexGrow: 1,
                    alignItems: "center",
                    paddingHorizontal: 7,
                    paddingVertical: 8,
                    borderRadius: 7,
                    backgroundColor: selected ? colors.surface2 : colors.surface1,
                  }}
                >
                  <Text
                    style={{
                      color: selected ? colors.accent : colors.foreground,
                      fontSize: 13,
                      fontWeight: "500",
                    }}
                  >
                    {kind === "all" ? t("screen.anyType") : t(`category.${kind}`)}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          <SettingsSwitch
            label={t("screen.includeInactive")}
            value={includeInactive}
            onValueChange={(includeInactive) => onChange({ ...filters, includeInactive })}
          />
        </View>
      ) : applied.length > 0 ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          {applied.map(({ label, clear }) => (
            <Pressable
              key={label}
              accessibilityRole="button"
              accessibilityLabel={t("screen.removeFilter", { label })}
              onPress={clear}
              hitSlop={{ top: 5, bottom: 5, left: 2, right: 2 }}
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                borderRadius: 18,
                paddingHorizontal: 10,
                paddingVertical: 7,
                backgroundColor: colors.surface2,
              }}
            >
              <Text style={{ color: colors.accent, fontSize: 12 }}>{label}</Text>
              <Icon name="X" size={13} color={colors.accent} />
            </Pressable>
          ))}
        </View>
      ) : null}
    </View>
  );
}
