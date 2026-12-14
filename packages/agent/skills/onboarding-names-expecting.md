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

When the baby has not arrived and no child is already here, that answers ages. Set `expecting` true and `ageGiven` true. Do not ask for the baby's name, age, or date of birth. One warm short line, then something relevant near them, such as prenatal or newborn classes, or one question about what they are looking for. When they named a day, `dueDate` is YYYY-MM-DD. When they named a month and no day, `dueMonth` is YYYY-MM and `dueDate` is empty. Do not invent a day, an age, or a birth date. If this reply still asks an age, set `stillAsksAge` true.

When a child is already here and they are also expecting, one short acknowledgment, then the next thing for that child. Do not stop at the congratulations. Do not invent a child or a birth date.

When this reply acknowledges an answer and asks that same question again, set `reasked` true.
