-- 固定支出：类别每月几号自动记一笔（如房租）。JSON：{ amount, day, note, since, through }，through 是已经记过的最后一个月
ALTER TABLE budget_categories ADD COLUMN fixed TEXT;
