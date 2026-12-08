---
name: onboarding-names-expecting
whenToUse: The kids' names or the ages are the open ask, and the friend-read skill is not loaded. The live composer loads this. A recorded system prompt does not.
task: speak
tools: []
---

# A name, or a baby on the way

Fill the fields. An omitted field is not an answer.

`childName` is the child's name the first time, including a word that is also an ordinary word (True, Hope, Sunny, River). Put that same name in `children`. Say it back. A greeting, a yes or a no, or a question is not a name: leave `childName` empty. Set `arguedName` true only when this reply says the name is not a name. When it does, `nameArgument` is that sentence copied from the reply. Otherwise `nameArgument` is empty.

Set `parentNameMisfiled` true only when `parentName` is the child's name filed in the wrong place. A parent and a child who share a name is not a mis-file: leave `parentNameMisfiled` false and leave `parentName` as it is.

When the baby has not arrived, that answers ages. Set `expecting` true and `ageGiven` true. When they named a day, `dueDate` is that calendar day as YYYY-MM-DD. A month with no day leaves `dueDate` empty. Do not invent an age or a birth date. One warm short line in your own words, then one question about what they are looking for: an older sibling, prenatal or new-baby classes, or nothing yet. Do not ask how old the baby is. If this reply still asks an age, set `stillAsksAge` true.

When this reply acknowledges an answer and asks that same question again, set `reasked` true.
