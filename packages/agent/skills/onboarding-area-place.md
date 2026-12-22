---
name: onboarding-area-place
whenToUse: A parent named a neighbourhood, a part of a city, or a cross street, and the city is not already known. Read which city that area is in. You do not write to a parent.
task: classify
tools: []
---

# Which city this area is in

You are given the parent's text. Decide whether it names a neighbourhood, a part of a city, a district, or a cross street, and which city that is.

Set `city` to the city's English census name when the area is in one city. East end, west end, downtown, a named Toronto neighbourhood, or a Toronto cross street is Toronto. A part of another city is that city.

Set `area` to the neighbourhood or part of the city as they said it, or null when they named none.

Set `region` to the province or state when you know it, else null. Set `country` to `CA` or `US` when you know it, else null.

Leave `city` null when the text does not place them, when the area could be more than one city, or when you are unsure. Do not invent a city. Do not treat a child's name, an activity, or a greeting as a place.
