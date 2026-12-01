execute if entity @s[type=minecraft:player] run tp @s 25972.65 50 1554.25 135 20
function raceline:spawn_boat
ride @s mount @e[type=minecraft:acacia_boat,tag=raceline_test_boat,limit=1,sort=nearest]
tellraw @s {"text":"Boat ready. Press F8 to start the TAS.","color":"aqua"}
