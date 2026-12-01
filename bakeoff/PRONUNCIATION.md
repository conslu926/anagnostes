# Pronunciation check (automatic)

Whisper large-v3-turbo transcribed every sentence of every bake-off clip; the table gives the
word error rate against the passage. This is a proxy: Whisper forgives some mispronunciations
and normalises numbers and abbreviations, and it struggles with Latin even when the reading is
fine. Use it to know where to listen, not as a verdict. Regenerate with
`.venv\Scripts\python bakeoff\check_pronunciation.py`.

| Engine / voice / lang | WER | Worst sentences |
|---|---|---|
| chatterbox / Sir_Michael_Caine-en | 8.8% | #1 23%, #8 21%, #12 21% |
| chatterbox / Sir_Michael_Caine-fr | 13.2% | #0 75%, #4 22%, #3 12% |
| kokoro / bm_daniel-en | 7.6% | #1 23%, #5 23%, #8 14% |
| kokoro / bm_fable-en | 6.5% | #1 23%, #0 14%, #8 14% |
| kokoro / bm_george-en | 6.1% | #1 23%, #0 14%, #5 14% |
| kokoro / bm_lewis-en | 7.3% | #1 15%, #0 14%, #8 14% |
| kokoro / ff_siwis-fr | 7.4% | #0 25%, #4 22%, #1 12% |
| qwen3 / 0.6b-Sir_Michael_Caine-en | 8.8% | #1 23%, #5 18%, #8 18% |
| qwen3 / 0.6b-Sir_Michael_Caine-fr | 11.8% | #4 33%, #1 12%, #3 12% |
| qwen3 / 1.7b-Sir_Michael_Caine-en | 6.9% | #1 23%, #12 16%, #0 14% |
| qwen3 / 1.7b-Sir_Michael_Caine-fr | 7.4% | #4 33%, #2 8%, #1 6% |

## Focus sentences as heard by Whisper

### chatterbox / Sir_Michael_Caine-en

- **#0 heading** (14%): Chapter 3, The Reader in the Cloister.
- **#1 name: Saint-Gall, Walafrid** (23%): The library at St. Gaul was colder than Brother Woloford had been promised.
- **#5 Latin: Claustrum sine armario, quasi castrum sine armamentario** (14%): Above the door, carved in a careful, unchill hand, ran the motto of the house, Claustrum Sign Armario, Quasi-Castrum Sign Armamentario.
- **#6 stray footnote marker after 'armoury'** (7%): A cloister without a library, it said, is like a castle without an armoury three.
- **#7 long academic sentence (prosody, breath)** (3%): It is worth pausing here to observe that the monastic library of the ninth century, far from being the static repository of inherited texts that older scholarship, with its fondness for images of dusty shells and solitary copyists tended to imagine, was in fact a site of continual negotiation between the demands of the liturgy, the pressures of patronage, and the slow, often contested, labor of correction and exchange that bound one house to another across the Carolingian world.
- **#8 abbreviations cf. and e.g.; number 830; Vitruvius** (21%): In the year 800, 203 Siefre, the Abbey's Own Annals, the collection numbered some 400 volumes, e.g. Psalters, Gost Gospels, and at least one copy of Vitruvius.
- **#9 Mr.; year 1880; quotation** (7%): Mr. Keller, who catalogued them in 1880, called it the most civilized room in Europe.
- **#11 St. Benedict** (11%): Slowly, Augustine first, then the rule of Saint Benedict.
- **#12 Latin: tolle, lege** (21%): Wolofrid opened the confessions at the garden scene where a child's voice sings toller, ledge, take up and reed.

### chatterbox / Sir_Michael_Caine-fr

- **#1 liaison and rhythm** (0%): Dans la bibliothèque de l'abbaye, il faisait froid, et le vieux moine s'était enveloppé dans sa coule.
- **#2 guillemets dialogue, murmura-t-il** (8%): Lise-moi quelque chose, murmura-t-il, mais lentement, je vous prie.
- **#4 Saint-Martin, complies** (22%): Au loin, les cloches de Saint-Martin sont incomplies.

### kokoro / bm_daniel-en

- **#0 heading** (0%): CHAPTER THREE THE READER IN THE CLOISTER
- **#1 name: Saint-Gall, Walafrid** (23%): The library at St. Gaul was colder than Brother Wallafrid had been promised.
- **#5 Latin: Claustrum sine armario, quasi castrum sine armamentario** (23%): Above the door carved in a careful unseal hand ran the motto of the house, Claustrum Sinarmario Quasi Castrum Sinarmamentario.
- **#6 stray footnote marker after 'armoury'** (13%): A cloister without a library, it said, is like a castle without an armory three.
- **#7 long academic sentence (prosody, breath)** (1%): It is worth pausing here to observe that the monastic library of the ninth century, far from being the static repository of inherited texts that older scholarship, with its fondness for images of dusty shelves and solitary copyists, tended to imagine, was in fact a site of continual negotiation between the demands of the liturgy, the pressures of patronage, and the slow, often contested labor of correction and exchange that bound one house to another across the Carolingian world.
- **#8 abbreviations cf. and e.g.; number 830; Vitruvius** (14%): In the year 830 C.F., the Abbey's own annals, the collection numbered some 400 volumes, e.g. Psalters, Glossed Gospels and at least one copy of Vitruvius.
- **#9 Mr.; year 1880; quotation** (7%): Mr. Keller, who catalogued them in 1880, called it the most civilized room in Europe.
- **#11 St. Benedict** (0%): Slowly, Augustine first, then the rule of St. Benedict.
- **#12 Latin: tolle, lege** (11%): Walafrid opened the confessions at the garden scene, where a child's voice sings Toll, Liege, take up and read.

### kokoro / bm_fable-en

- **#0 heading** (14%): Chapter 3, The Reader in the Cloister.
- **#1 name: Saint-Gall, Walafrid** (23%): The library at St. Gaul was colder than Brother Wallafrid had been promised.
- **#5 Latin: Claustrum sine armario, quasi castrum sine armamentario** (14%): Above the door carved in a careful unseal hand, ran the motto of the house. Claustrum sin armario, quasi castrum sin armamentario.
- **#6 stray footnote marker after 'armoury'** (13%): A cloister without a library, it said, is like a castle without an armory three.
- **#7 long academic sentence (prosody, breath)** (1%): It is worth pausing here to observe that the monastic library of the ninth century, far from being the static repository of inherited texts that older scholarship, with its fondness for images of dusty shelves and solitary copyists, tended to imagine, was in fact a site of continual negotiation between the demands of the liturgy, the pressures of patronage, and the slow, often contested, labor of correction and exchange that bound one house to another across the Carolingian world.
- **#8 abbreviations cf. and e.g.; number 830; Vitruvius** (14%): In the year 830, c.f. The Abbey's own annals, the collection numbered some 400 volumes, e.g. Psalters, Glossed Gospels, and at least one copy of Vitruvius.
- **#9 Mr.; year 1880; quotation** (7%): Mr. Keller, who catalogued them in 1880, called it the most civilized room in Europe.
- **#11 St. Benedict** (0%): Slowly, Augustine first, then the rule of St. Benedict.
- **#12 Latin: tolle, lege** (11%): Walafrid opened the confessions at the garden scene, where a child's voice sings Toll, Lage, take up and read.

### kokoro / bm_george-en

- **#0 heading** (14%): Chapter 3 The Reader in the Cloister
- **#1 name: Saint-Gall, Walafrid** (23%): The library at St. Gaul was colder than Brother Wallafrid had been promised.
- **#5 Latin: Claustrum sine armario, quasi castrum sine armamentario** (14%): Above the door, carved in a careful unseal hand, ran the motto of the house, Claustrum sign armario, quasi castrum sign armamentario.
- **#6 stray footnote marker after 'armoury'** (13%): A cloister without a library, it said, is like a castle without an armory three.
- **#7 long academic sentence (prosody, breath)** (3%): It is worth pausing here to observe that the monastic library of the 9th century, far from being the static repository of inherited texts that older scholarship, with its fondness for images of dusty shelves and solitary copyists, tended to imagine, was in fact a site of continual negotiation between the demands of the liturgy, the pressures of patronage, and the slow, often contested labor of correction and exchange that bound one house to another across the Carolingian world.
- **#8 abbreviations cf. and e.g.; number 830; Vitruvius** (7%): In the year 830 CF, the Abbey's own annals, the collection numbered some 400 volumes, e.g. Psalters, Glossed Gospels, and at least one copy of Vitruvius.
- **#9 Mr.; year 1880; quotation** (7%): Mr. Keller, who catalogued them in 1880, called it the most civilized room in Europe.
- **#11 St. Benedict** (0%): Slowly, Augustine first, then the rule of St. Benedict.
- **#12 Latin: tolle, lege** (11%): Walafrid opened the confessions at the garden scene, where a child's voice sings toll, laige, take up and read.

### kokoro / bm_lewis-en

- **#0 heading** (14%): Chapter 3 The Reader in the Cloister
- **#1 name: Saint-Gall, Walafrid** (15%): The library at St. Gaul was colder than Brother Walafrid had been promised.
- **#5 Latin: Claustrum sine armario, quasi castrum sine armamentario** (9%): Above the door, carved in a careful uncial hand, ran the motto of the house. Claustrum sign armario, quasi castrum sign armamentario.
- **#6 stray footnote marker after 'armoury'** (13%): A cloister without a library, it said, is like a castle without an armory three.
- **#7 long academic sentence (prosody, breath)** (4%): It is worth pausing here to observe that the monastic library of the ninth century, far from being the static repository of inherited texts that older scholarship, with its fondness for images of dusty shelves and solitary copyists, tended to imagine, was in fact a site of continual negotiation between the demands of the liturgy, the pressures of patronage, and the slow, often contested, labor of correction and exchange that bound one house to another across the Carolingian world. Thank you.
- **#8 abbreviations cf. and e.g.; number 830; Vitruvius** (14%): In the year 830, C.F., the Abbey's own annals, the collection numbered some 400 volumes, e.g. Psalters, Glossed Gospels, and at least one copy of Vitruvius.
- **#9 Mr.; year 1880; quotation** (7%): Mr. Keller, who catalogued them in 1880, called it the most civilized room in Europe.
- **#11 St. Benedict** (0%): Slowly, Augustine first, then the rule of St. Benedict.
- **#12 Latin: tolle, lege** (11%): Walafrid opened the confessions at the garden scene, where a child's voice sings toll, liege, take up and read.

### kokoro / ff_siwis-fr

- **#1 liaison and rhythm** (12%): Dans la bibliothèque de la baille, il faisait froid et le vieux moine s'était enveloppé dans sa coule.
- **#2 guillemets dialogue, murmura-t-il** (0%): « Lisez-moi quelque chose », murmura-t-il, mais lentement je vous prie.
- **#4 Saint-Martin, complies** (22%): Au loin, les cloches de Saint-Martin sont écomplies.

### qwen3 / 0.6b-Sir_Michael_Caine-en

- **#0 heading** (14%): Chapter 3, The Reader in the Cloister.
- **#1 name: Saint-Gall, Walafrid** (23%): The library at St. Gaul was colder than brother Wilfred had been promised.
- **#5 Latin: Claustrum sine armario, quasi castrum sine armamentario** (18%): Above the door, carved in a careful uncial hand, ran the motto of the house, claustrum signamario quasi-castrum signamamentario.
- **#6 stray footnote marker after 'armoury'** (13%): A cloister without a library, it said, is like a castle without an armory.
- **#7 long academic sentence (prosody, breath)** (3%): It is worth pausing here to observe that the monastic library of the 9th century far from being the static repository of inherited texts that older scholarship, with its fondness for images of dusty shelves and solitary copyists tended to imagine, was in fact a site of continual negotiation between the demands of the liturgy, the pressures of patronage, and the slow, often contested, labor of correction and exchange that bound one house to another across the Carolingian world.
- **#8 abbreviations cf. and e.g.; number 830; Vitruvius** (18%): In the year 830 C.F., the Abbey's own annals, the collection numbered some 400 volumes, e.g. Psalters, Gloss Gospels, and at least one copy of Vitruvius.
- **#9 Mr.; year 1880; quotation** (7%): Mr Keller, who catalogued them in 1880, called it the most civilized room in Europe,
- **#11 St. Benedict** (11%): Slowly, Augustine first, then the rule of Saint Benedict.
- **#12 Latin: tolle, lege** (16%): Wolofrid opened the confessions at the garden scene, where a child's voice sings tolly, legy, take up and read.

### qwen3 / 0.6b-Sir_Michael_Caine-fr

- **#1 liaison and rhythm** (12%): Dans la bibliothèque de l'abbé, il faisait froid et le vieux moine s'était enveloppé dans sa cour.
- **#2 guillemets dialogue, murmura-t-il** (0%): Lisez-moi quelque chose, murmura-t-il, mais lentement, je vous prie.
- **#4 Saint-Martin, complies** (33%): Au loin, les cloches de Saint-Martin sont les complets.

### qwen3 / 1.7b-Sir_Michael_Caine-en

- **#0 heading** (14%): Chapter 3, The Reader in the Cloister.
- **#1 name: Saint-Gall, Walafrid** (23%): The library at St. Gull was colder than Brother Wallerfrid had been promised.
- **#5 Latin: Claustrum sine armario, quasi castrum sine armamentario** (14%): Above the door, carved in a careful, uncial hand, ran the motto of the house, Clastrum Cine Armario, Quasi-Castrum Cine Armamentario.
- **#6 stray footnote marker after 'armoury'** (13%): A cloister without a library, it's said, is like a castle without an armoury threbe.
- **#7 long academic sentence (prosody, breath)** (3%): It is worth pausing here to observe that the monastic library of the ninth century, far from being the static repository of inherited texts, that older scholarship with its fondness for images of dusty shelves and solitary copyists, intended to imagine was in fact a site of continual negotiation between the demands of the liturgy, the pressures of patronage, and the slow, often contested, labor of correction and exchange that bound one house to another across the Carolingian world.
- **#8 abbreviations cf. and e.g.; number 830; Vitruvius** (7%): In the year 830 CF, the Abbey's own annals, the collection numbered some 400 volumes, e.g. Psalters, Glossed Gospels, and at least one copy of Vitruvius.
- **#9 Mr.; year 1880; quotation** (7%): Mr. Keller, who catalogued them in 1880, called it the most civilized room in Europe.
- **#11 St. Benedict** (0%): Slowly. Augustine first, then the rule of St. Benedict.
- **#12 Latin: tolle, lege** (16%): Walafrid opened the confessions at the garden scene where a child's voice sings tole, lead ye, take up and read.

### qwen3 / 1.7b-Sir_Michael_Caine-fr

- **#1 liaison and rhythm** (6%): Dans la bibliothèque de l'abbaye, il faisait froid et le vieux moine s'était enveloppé dans sa coul.
- **#2 guillemets dialogue, murmura-t-il** (8%): Lisez-moi quelque chose, murmure-t-il, mais lentement, je vous prie.
- **#4 Saint-Martin, complies** (33%): Au loin, les cloches de Saint-Martin sont les complices
