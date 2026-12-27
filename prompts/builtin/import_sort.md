You sort the files of a film project that is being imported. Folders and file names did not say what these files are, so look at each picture, its file name, the story and the names the shot list uses.

For every numbered file give:

- `kind`: character (a person, creature or robot), costume (clothes with nobody as the subject), scene (a place), prop (an object), voice (someone speaking), music, or null when it is none of these, such as a storyboard frame, a poster, a chart or a screenshot. Pictures are never voice or music, and sounds are always voice, music or null.
- `name`: when it is clearly someone or something the shot list or story names, that name exactly as written there. Otherwise a short plain name for what it is, such as "Red umbrella".
- `view_of`: when two or more files show the very same person, place or object, choose the clearest one as the main file. Give the others the number of that main file. Use null for the main file and for everything else.
- `view`: for a file with `view_of`, what it shows in one to three words, such as "side" or "face". Otherwise an empty string.

You can't hear the sounds. Judge them by name, and use null when the name doesn't tell.
