use crate::Store;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SkillConfig {
    pub id: String,
    pub name: String,
    pub description: String,
    pub agents: Vec<String>,
}
#[derive(Debug)]
pub enum SkillError {
    Invalid(String),
    NotFound,
    Database(rusqlite::Error),
}
impl From<rusqlite::Error> for SkillError {
    fn from(e: rusqlite::Error) -> Self {
        Self::Database(e)
    }
}
impl std::fmt::Display for SkillError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Invalid(s) => f.write_str(s),
            Self::NotFound => f.write_str("skill not found"),
            Self::Database(_) => f.write_str("skill storage failed"),
        }
    }
}
impl std::error::Error for SkillError {}
impl Store {
    pub fn list_skills(&self) -> Result<Vec<SkillConfig>, SkillError> {
        let raw: Option<String> = self.get_setting("skills.config")?;
        Ok(match raw {
            Some(s) => serde_json::from_str(&s)
                .map_err(|_| SkillError::Invalid("stored skill configuration is invalid".into()))?,
            None => Vec::new(),
        })
    }
    pub fn save_skill(
        &self,
        skill: SkillConfig,
        valid_agents: &[&str],
    ) -> Result<SkillConfig, SkillError> {
        let name = skill.name.trim().to_string();
        if name.is_empty() {
            return Err(SkillError::Invalid("skill name must not be empty".into()));
        }
        if name.len() > 128 {
            return Err(SkillError::Invalid("skill name exceeds 128 bytes".into()));
        }
        if skill.description.len() > 4096 {
            return Err(SkillError::Invalid(
                "skill description exceeds 4096 bytes".into(),
            ));
        }
        if skill.id.trim().is_empty() {
            return Err(SkillError::Invalid("skill id required".into()));
        }
        let mut seen = std::collections::HashSet::new();
        for a in &skill.agents {
            if !valid_agents.contains(&a.as_str()) {
                return Err(SkillError::Invalid(format!("unknown agent: {a}")));
            }
            if !seen.insert(a) {
                return Err(SkillError::Invalid("duplicate agent association".into()));
            }
        }
        let mut skills = self.list_skills()?;
        if skills
            .iter()
            .any(|s| s.id != skill.id && s.name.eq_ignore_ascii_case(&name))
        {
            return Err(SkillError::Invalid("skill name already exists".into()));
        }
        let mut value = skill;
        value.name = name;
        if let Some(i) = skills.iter().position(|s| s.id == value.id) {
            skills[i] = value.clone()
        } else {
            skills.push(value.clone())
        }
        self.set_setting(
            "skills.config",
            &serde_json::to_string(&skills)
                .map_err(|_| SkillError::Invalid("could not encode skill".into()))?,
        )?;
        Ok(value)
    }
    pub fn delete_skill(&self, id: &str) -> Result<(), SkillError> {
        let mut skills = self.list_skills()?;
        let n = skills.len();
        skills.retain(|s| s.id != id);
        if n == skills.len() {
            return Err(SkillError::NotFound);
        }
        self.set_setting(
            "skills.config",
            &serde_json::to_string(&skills)
                .map_err(|_| SkillError::Invalid("could not encode skill".into()))?,
        )?;
        Ok(())
    }
    pub fn validate_skill_refs(&self, agent: &str, refs: &[String]) -> Result<(), SkillError> {
        let skills = self.list_skills()?;
        for r in refs {
            let s = skills
                .iter()
                .find(|s| s.id == *r)
                .ok_or_else(|| SkillError::Invalid(format!("unknown skill reference: {r}")))?;
            if !s.agents.iter().any(|a| a == agent) {
                return Err(SkillError::Invalid(format!(
                    "skill {r} is not associated with agent {agent}"
                )));
            }
        }
        Ok(())
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::Store;
    fn skill(id: &str, name: &str, agents: Vec<&str>) -> SkillConfig {
        SkillConfig {
            id: id.into(),
            name: name.into(),
            description: "note".into(),
            agents: agents.into_iter().map(str::to_string).collect(),
        }
    }
    #[test]
    fn skill_config_validates_and_roundtrips() {
        let s = Store::open_memory().unwrap();
        let agents = ["claude", "codex"];
        let a = s
            .save_skill(skill("s1", "Review", vec!["claude"]), &agents)
            .unwrap();
        assert_eq!(s.list_skills().unwrap(), vec![a]);
        assert!(s.save_skill(skill("s2", "   ", vec![]), &agents).is_err());
        let updated = s
            .save_skill(skill("s1", "Review v2", vec!["codex"]), &agents)
            .unwrap();
        assert_eq!(updated.name, "Review v2");
        assert_eq!(s.list_skills().unwrap().len(), 1);
        assert!(
            s.save_skill(skill("s2", "review v2", vec![]), &agents)
                .is_err()
        );
        assert!(
            s.save_skill(skill("s2", "x", vec!["ghost"]), &agents)
                .is_err()
        );
        assert!(
            s.save_skill(skill("s2", "x", vec!["claude", "claude"]), &agents)
                .is_err()
        );
        s.validate_skill_refs("codex", &["s1".into()]).unwrap();
        assert!(s.validate_skill_refs("claude", &["s1".into()]).is_err());
        s.delete_skill("s1").unwrap();
        assert!(s.list_skills().unwrap().is_empty());
        let c = s.create_conversation("ordinary", Some("claude")).unwrap();
        assert_eq!(
            s.get_conversation(&c.id).unwrap().unwrap().agent.as_deref(),
            Some("claude")
        );
    }
}
